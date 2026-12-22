const express = require('express');
const router = express.Router();
const authMiddleware = require('../middleware/authMiddleware');
const authorizeRoles = require('../middleware/authorizeRoles');
const db = require('../models/db');

// Public endpoint to fetch translations for a language code
// GET /api/i18n/:code  e.g., /api/i18n/en
router.get('/i18n/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim();

    if (!code) {
      return res.status(400).json({ error: 'Language code is required' });
    }

    // Find language by code and ensure it is active
    const { data: language, error: langError } = await db
      .from('languages')
      .select('id, code')
      .eq('code', code)
      .eq('is_active', true)
      .maybeSingle();

    if (langError) {
      return res.status(500).json({ error: langError.message });
    }
    if (!language) {
      return res.status(404).json({ error: 'Language not found or inactive' });
    }

    // Paginate translations past PostgREST 1000-row cap
    const pageSize = 1000;
    let from = 0;
    const allTranslations = [];
    while (true) {
      const { data: page, error: trError } = await db
        .from('i18n_translations')
        .select('value, i18n_keys ( key, namespace )')
        .eq('language_id', language.id)
        .range(from, from + pageSize - 1);

      if (trError) {
        return res.status(500).json({ error: trError.message });
      }
      if (!page || page.length === 0) break;
      allTranslations.push(...page);
      if (page.length < pageSize) break;
      from += pageSize;
    }

    // Build a flat dictionary: key -> value
    const dictionary = {};
    for (const row of allTranslations) {
      const k = row?.i18n_keys?.key;
      const v = row?.value;
      if (typeof k === 'string' && typeof v === 'string') {
        dictionary[k] = v;
      }
    }

    res.set('Cache-Control', 'public, max-age=300');
    return res.json(dictionary);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Public endpoint to fetch recent translations inserted
// GET /api/i18n/translations/recent
router.get('/i18n/translations/recent', authMiddleware, authorizeRoles('Admin'), async (req, res) => {
  try {

    // Fetch translations joined with keys for this language
    const { data: translations, error: trError } = await db
      .from('i18n_translations')
      .select('value,i18n_keys( key,namespace,description),language_id(code, name),updated_at')
      .order('updated_at', { ascending: false })
      .limit(10);

    if (trError) {
      return res.status(500).json({ error: trError.message });
    }

    return res.json(translations);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * PUT /api/i18n/:code/:namespace/:key/:value
 * Upserts a new i18n translation.
 * Expected body: { value }
 */
router.put('/i18n/new', authMiddleware, authorizeRoles('Admin'), async (req, res) => {
  const { code, namespace, key, value, description } = req.body;

  try {

    let { data: keyData, error: keyError } = await db
      .from('i18n_keys')
      .upsert({
          namespace: namespace,
          key: key,
          description: description
      }, { onConflict: 'key' })
      .select();

    if (keyError || !keyData || keyData.length === 0) {
      console.error("Error upserting i18n key:", keyError);
      return res.status(500).json({ error: keyError?.message || 'Failed to upsert i18n key' });
    }

    const { data: lang, error: langError } = await db
      .from('languages')
      .select('id')
      .eq('code', code)
      .maybeSingle();

    if (langError || !lang) {
      return res.status(400).json({ error: `Language '${code}' not found or inactive` });
    }

    const { data, error } = await db
      .from('i18n_translations')
      .upsert({
          language_id: lang.id,
          key_id: keyData[0].id,
          value: value,
          updated_at: new Date().toISOString()
      }, { onConflict: "language_id,key_id" })
      .select();

    if (error) {
      console.error("Error upserting i18n translation:", error);
      return res.status(500).json({ error: error.message });
    }
    
    res.status(201).json(data[0]);
  } catch (err) {
    console.error("Unexpected error in i18n translation endpoint:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

module.exports = router;


