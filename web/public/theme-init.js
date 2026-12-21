// 首屏前应用主题，避免深色用户看到白闪（CSP script-src 'self' 下必须外链）
(function () {
  try {
    var saved = localStorage.getItem('api-check.theme');
    var theme =
      saved === 'light' || saved === 'dark'
        ? saved
        : window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
    document.documentElement.dataset.theme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0b1220' : '#f4f6fb');
    var lang = localStorage.getItem('api-check.lang');
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
  } catch (e) {
    document.documentElement.dataset.theme = 'light';
  }
})();
