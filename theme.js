// Resolve a visitor's explicit choice before the first paint. Storage is optional.
const page = document.documentElement;
try {
  if (localStorage.getItem('axdrift-theme') === 'light') page.dataset.theme = 'light';
} catch { /* Use the default theme in storage-restricted contexts. */ }
page.classList.add('js');
