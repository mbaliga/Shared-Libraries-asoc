// Who may record a face or a voice. Not while locked, and not over someone already enrolled unless the device
// unlock (the app's `authorise`) says so.
export async function mayEnrol({ vault, subject, kind, modelId, authorise }) {
  if (await vault.lockedUntil(subject, kind)) return { status: 'locked' };
  if (authorise) {
    let yes = false;
    try { yes = (await authorise(subject)) === true; } catch { /* treated as no */ }
    return yes ? null : { status: 'declined' };
  }
  return (await vault.load(subject, kind, modelId)) ? { status: 'fail', reason: 'already-enrolled' } : null;
}
