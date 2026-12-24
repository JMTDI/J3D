// iOS greys out files whose type it doesn't know (.step, .fcstd), so no filter there; the importer checks the name.
const IOS = /iP(ad|hone|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// The input stays in the page until it is used: one that nothing refers to can be thrown away while the file
// chooser is still open, and then picking a file silently does nothing.
let waiting = null;
export function pickFile(accept, onPick, multiple = false) {
  waiting?.remove();
  const inp = waiting = document.createElement('input');
  inp.type = 'file'; inp.multiple = multiple;
  inp.style.display = 'none';
  if (!IOS) inp.accept = accept;
  inp.onchange = () => { inp.remove(); if (inp.files.length) onPick(multiple ? [...inp.files] : inp.files[0]); };
  document.body.append(inp);
  inp.click();
}
