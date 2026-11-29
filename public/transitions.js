// Loaded in <head> without defer: pagereveal fires before the first paint, so a deferred script would miss it.
// Opening a question, channel or session slides it in from the right and going back slides it out, as on
// iPhone. Tab switches, reloads and browsers without the Navigation API keep the stylesheet's cross-fade.
const detailPage = url => { const { pathname } = new URL(url); return pathname === '/settings' || pathname.split('/').length > 2; };
addEventListener('pagereveal', event => {
  const activation = window.navigation?.activation;
  if (!event.viewTransition || !activation?.from || !activation.entry || activation.navigationType === 'reload') return;
  const from = detailPage(activation.from.url);
  const to = detailPage(activation.entry.url);
  if (from !== to) event.viewTransition.types?.add(to ? 'push' : 'pop');
});
