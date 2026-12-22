// iOS greys out files whose type it doesn't know (.step, .fcstd), so no filter there; the importer checks the name.
const IOS = /iP(ad|hone|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export function pickFile(accept, onPick, multiple = false) {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.multiple = multiple;
  if (!IOS) inp.accept = accept;
  inp.onchange = () => { if (inp.files.length) onPick(multiple ? [...inp.files] : inp.files[0]); };
  inp.click();
}
