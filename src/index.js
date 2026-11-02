// Public library API.
export { prepare, renderPageText, pageFileName } from './prepare.js';
export { extractWords } from './words.js';
export { validateExtraction, buildReview, parseRef, resolveWords, wordsToRects, ROLES, STATUSES, DECLARABLE } from './validate.js';
export { findText } from './find.js';
export { createServer, startServer } from './server.js';
export { FILES, defaultRoot, listSlugs, slugify, isValidSlug, extractionDir } from './store.js';
export { normalizeText, numbersIn, valueAppearsIn } from './text.js';
export { exportData, exportCsv, exportSchema } from './export.js';
export { migrateExtraction, renameKeys, wordKeys, FORMAT } from './migrate.js';
export { DEFS, shapeOf, literalParts, rangeIssues, formatValue, describeType, columnsFor, isValidUnit } from './types.js';
export { compileField, checkFieldValue, createAjv, loadDefs, formatErrors } from './schema.js';
export { parse as parseExpr, analyze as analyzeExpr, evaluate as evaluateExpr, render as renderExpr, ExprError, FUNCTIONS } from './expr.js';
export { compileChecks, runChecks, CHECK_STATUSES } from './checks.js';
// Human review log: read-only on purpose (verdicts are written only by the viewer server for a person).
export { readAudit, applyAudit, claimFingerprint, useFingerprint, combineStates, canonicalJson, REVIEW_STATES, VERDICTS, AUDIT_FILE } from './audit.js';
