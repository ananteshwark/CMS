// The contract-authoring workflow's stages, in the order STAGE_LABELS has them
// in backend/app/api/authoring_api.py.
//
// The server sends its own English labels plus an index into them; the index is
// what the screens read, against these keys. Two screens show this stepper — the
// drafting queue and the workspace — and a second copy of the list is how they
// would drift apart, so there is one.
//
// A `stages` array of a different length means the server's list and this one
// have diverged, and the caller falls back to the server's own words rather
// than confidently showing the wrong stage name.
export const STAGE_KEYS = [
  'authorStage.draftCompletion',
  'authorStage.internalReview',
  'authorStage.vendorReview',
  'authorStage.readyForSignature',
  'authorStage.sentForSignature',
  'authorStage.signed',
]

/** The label for stage `index`, given the `stages` array the server sent. */
export function stageLabel(stages, index, t) {
  return stages.length === STAGE_KEYS.length ? t(STAGE_KEYS[index]) : stages[index]
}
