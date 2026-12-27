'use strict';
/** lab/library.js — registry of strategies: uploaded .py files (many at once, or a .zip) and visual specs (JSON, never .py). */
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const bridge = require('./pybridge');
const { compileSpec, validateSpec } = require('./spec');
const { readZip } = require('./zip');
const { normalizeRanking, normalizeCarry } = require('./portfolio');
const PORTFOLIO_KINDS = { ranking: 'Cross-sectional ranking', carry: 'Funding carry (spot + perp)' };

const slug = s => String(s || 'strategy').toLowerCase().replace(/\.[a-z]+$/, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'strategy';
const MAX_FILE = 2 * 1024 * 1024;

function createLibrary({ dataDir }) {
  const dir = path.join(dataDir, 'strategies'); const indexFile = path.join(dir, 'index.json');
  fs.mkdirSync(dir, { recursive: true });
  const load = () => { try { return JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch (_) { return []; } };
  const save = idx => { const tmp = indexFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(idx, null, 1)); fs.renameSync(tmp, indexFile); };

  const list = () => load().sort((a, b) => a.name.localeCompare(b.name));
  const get = id => load().find(e => e.id === id) || null;

  function upsert(entries, sourceKey) {
    const idx = load().filter(e => e.sourceKey !== sourceKey);
    idx.push(...entries); save(idx);
  }

  async function addPython(fileName, text) {
    if (Buffer.byteLength(text) > MAX_FILE) throw new Error(`${fileName} is larger than 2MB`);
    const base = slug(fileName); const file = path.join(dir, base + '.py');
    fs.writeFileSync(file, text);
    let info;
    try { info = await bridge.inspectFile(file); }
    catch (e) {
      const entry = { id: base, name: base, kind: 'python', file: base + '.py', sourceKey: base, status: 'error', error: e.message + (e.where ? ` (${e.where})` : ''), addedAt: Date.now() };
      upsert([entry], base); return [entry];
    }
    const entries = info.strategies.map(s => ({
      id: info.strategies.length === 1 ? base : `${base}__${slug(s.className)}`, name: s.className === 'populate' ? base : s.className,
      kind: 'python', format: s.kind, file: base + '.py', className: s.className, sourceKey: base, status: 'ok',
      timeframe: s.config.timeframe, config: s.config, warnings: s.warnings, params: s.params, addedAt: Date.now(),
    }));
    upsert(entries, base); return entries;
  }

  function addVisual(spec, { replaceId } = {}) {
    const errs = validateSpec(spec); if (errs.length) { const e = new Error(errs.join(' ')); e.validation = errs; throw e; }
    const base = replaceId || slug(spec.name || 'visual') + '_' + crypto.createHash('md5').update(JSON.stringify(spec)).digest('hex').slice(0, 4);
    const id = replaceId || base;
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(spec, null, 1));
    const entry = { id, name: spec.name || id, kind: 'visual', file: id + '.json', sourceKey: id, status: 'ok', timeframe: spec.timeframe, config: compileSpec(spec).strategy, warnings: [], addedAt: Date.now() };
    upsert([entry], id); return entry;
  }

  /** Built-in portfolio strategies (cross-sectional ranking, hedged funding carry): JSON parameters, no code. */
  function addPortfolio(spec, { replaceId } = {}) {
    if (!spec || !PORTFOLIO_KINDS[spec.strategy]) throw new Error('Portfolio strategy must be "ranking" or "carry".');
    const params = spec.strategy === 'ranking' ? normalizeRanking(spec.params) : normalizeCarry(spec.params);
    const clean = { type: 'portfolio', strategy: spec.strategy, name: String(spec.name || PORTFOLIO_KINDS[spec.strategy]).slice(0, 60), timeframe: spec.timeframe || (spec.strategy === 'ranking' ? '1d' : '1h'), params: spec.params || {} };
    const id = replaceId || slug(clean.name) + '_' + crypto.createHash('md5').update(JSON.stringify(clean)).digest('hex').slice(0, 4);
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(clean, null, 1));
    const entry = { id, name: clean.name, kind: 'portfolio', portfolio: spec.strategy, file: id + '.json', sourceKey: id, status: 'ok', timeframe: clean.timeframe, config: clean.params, effective: params, warnings: [], addedAt: Date.now() };
    upsert([entry], id); return entry;
  }

  /** files: [{name, text? , b64?}] — .py, .json (visual spec) or .zip containing either. */
  async function addFiles(files) {
    const items = [];
    for (const f of files) {
      const buf = f.b64 != null ? Buffer.from(f.b64, 'base64') : Buffer.from(f.text || '', 'utf8');
      if (/\.zip$/i.test(f.name)) { try { for (const z of readZip(buf)) items.push({ name: z.name, text: z.data.toString('utf8') }); } catch (e) { items.push({ name: f.name, error: e.message }); } }
      else items.push({ name: f.name, text: buf.toString('utf8') });
    }
    const results = []; let i = 0;
    const worker = async () => {
      while (i < items.length) {
        const it = items[i++];
        if (it.error) { results.push({ file: it.name, ok: false, error: it.error }); continue; }
        try {
          if (/\.py$/i.test(it.name)) {
            if (/^__init__|^setup\.py$|^conftest/.test(it.name)) { results.push({ file: it.name, ok: false, error: 'skipped (not a strategy file)' }); continue; }
            const es = await addPython(it.name, it.text);
            for (const e of es) results.push({ file: it.name, ok: e.status === 'ok', id: e.id, name: e.name, timeframe: e.timeframe, error: e.error, warnings: e.warnings });
          } else if (/\.json$/i.test(it.name)) { const js = JSON.parse(it.text); const e = js && js.type === 'portfolio' ? addPortfolio(js) : addVisual(js); results.push({ file: it.name, ok: true, id: e.id, name: e.name, timeframe: e.timeframe }); }
          else results.push({ file: it.name, ok: false, error: 'skipped (only .py, .json and .zip are accepted)' });
        } catch (e) { results.push({ file: it.name, ok: false, error: e.message }); }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return results.sort((a, b) => a.file.localeCompare(b.file));
  }

  function remove(id) {
    const idx = load(); const e = idx.find(x => x.id === id); if (!e) return false;
    const rest = idx.filter(x => x.id !== id);
    if (!rest.some(x => x.file === e.file)) { try { fs.unlinkSync(path.join(dir, e.file)); } catch (_) {} }
    save(rest); return true;
  }
  const pathOf = e => path.join(dir, e.file);
  const readSpec = e => JSON.parse(fs.readFileSync(pathOf(e), 'utf8'));
  const readSource = e => fs.readFileSync(pathOf(e), 'utf8');
  return { list, get, addPython, addVisual, addPortfolio, addFiles, remove, pathOf, readSpec, readSource, dir };
}
module.exports = { createLibrary, slug };
