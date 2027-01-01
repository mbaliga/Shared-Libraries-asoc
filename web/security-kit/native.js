// The Capacitor plugin in security-capacitor/, when the page runs inside an app that has it.
export function nativePlugin() {
  const cap = globalThis.Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  return cap.isPluginAvailable?.('AsocSecurity') ? cap.Plugins?.AsocSecurity ?? null : null;
}
