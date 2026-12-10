/* codes.js: the invented finding and error codes that owner decision D4 ratifies into the proposed v1.1 loop-validation-rules
   registry (contracts/loops/loop-validation-rules.v1.1-compat.proposed.json, PROPOSED for Fonebrew ratification). Each name an
   engine or app already emits stays what it emits (`code`); the registry gives it a numbered code (`registryCode`) and lists the
   name as its `alias`, the same scheme compat.js COMPAT_CODES uses for LOOP-COMPAT-*. test/codes-registry.test.js ties these
   tables to the registry file and to the codes the sources emit, so neither can drift.

   - SCHEMA: the provisional schema-layer code of validate.js and Validate.kt (a JSON Schema failure, or a schema-level extra).
   - STAGE_PRESENTER_CODES: Fonebrew ui/loops/StagePresenter.kt validationSummary (android-ide-core a7e64b1).
   - DESIGNER_CODES: designer.js validateLoop's own findings (the host's step kinds and the designer's limits).
   - LIBRARY_CODES: library.js LibraryError codes (LOOP-ID-002 is already a v1 registry code and is not listed).
   - RUNTIME_CODES: the money and usage error names of budget.js, pricing.js and graph-runner.js. */

export const SCHEMA_CODES = Object.freeze({ SCHEMA: 'LOOP-SCHEMA-003' });
export const STAGE_PRESENTER_CODES = Object.freeze({
  'LOOP-GRAPH-NO-START': 'LOOP-GRAPH-005',
  'LOOP-GRAPH-NO-END': 'LOOP-GRAPH-006',
  'LOOP-GRAPH-UNREACHABLE': 'LOOP-GRAPH-007',
  'LOOP-PARAMS-UNFILLED': 'LOOP-PARAMS-001',
  'LOOP-STRUCT-NON-STRUCTURABLE': 'LOOP-STRUCT-001',
});
export const DESIGNER_CODES = Object.freeze({
  'DESIGNER-NOT-A-LOOP': 'LOOP-DESIGNER-001',
  'DESIGNER-KIND-UNKNOWN': 'LOOP-DESIGNER-002',
  'DESIGNER-KIND-SINGLE': 'LOOP-DESIGNER-003',
  'DESIGNER-KIND-REQUIRED': 'LOOP-DESIGNER-004',
  'DESIGNER-KIND-NEEDS': 'LOOP-DESIGNER-005',
  'DESIGNER-KIND-PROMPT': 'LOOP-DESIGNER-006',
  'DESIGNER-KIND-NODE-ID': 'LOOP-DESIGNER-007',
  'DESIGNER-MAX-STEPS': 'LOOP-DESIGNER-008',
  'DESIGNER-BUDGET-STEPS': 'LOOP-DESIGNER-009',
});
export const LIBRARY_CODES = Object.freeze({
  'LIBRARY-NOT-EDITABLE': 'LOOP-LIBRARY-001',
  'LIBRARY-INVALID': 'LOOP-LIBRARY-002',
  'LIBRARY-NO-SUCH-LOOP': 'LOOP-LIBRARY-003',
  'LIBRARY-NO-PROFILE': 'LOOP-LIBRARY-004',
});
/** Run-time money and usage errors (owner decision D2): MoneyError codes of budget.js / pricing.js and the usage-report hook error of
 *  graph-runner.js (and their Kotlin ports). LOOP-BUDGET-003 is emitted as its numbered code and needs no alias. */
export const RUNTIME_CODES = Object.freeze({
  'LOOP-BUDGET-OVERRIDE': 'LOOP-BUDGET-004',
  'LOOP-MONEY': 'LOOP-BUDGET-005',
  'LOOP-PRICING-RATE': 'LOOP-PRICING-001',
  'LOOP-USAGE-INVALID': 'LOOP-USAGE-001',
});
/** Every alias -> numbered code of the proposed v1.1 registry outside LOOP-COMPAT (compat.js COMPAT_CODES has those). */
export const V1_1_CODES = Object.freeze({ ...SCHEMA_CODES, ...STAGE_PRESENTER_CODES, ...DESIGNER_CODES, ...LIBRARY_CODES, ...RUNTIME_CODES });
/** The numbered registry code for an emitted name (an already-numbered code is returned as it is; unknown: null). */
export function registryCodeOf(code) {
  if (typeof code !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(V1_1_CODES, code)) return V1_1_CODES[code];
  return /^LOOP-[A-Z]+-[0-9]{3}$/.test(code) ? code : null;
}
