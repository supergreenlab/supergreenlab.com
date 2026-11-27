export default ({ store }) => {
  const reconcile = () => {
    if (document.visibilityState === 'hidden') return
    store.dispatch('checkout/reconcileCheckouts')
  }
  // pageshow also runs when the browser restores SGL from its back/forward cache.
  window.addEventListener('pageshow', reconcile)
  window.addEventListener('focus', reconcile)
  document.addEventListener('visibilitychange', reconcile)
  window.addEventListener('storage', event => {
    if (event.key === 'checkout9') store.dispatch('checkout/syncStorage')
  })
}
