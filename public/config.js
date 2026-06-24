// API Configuration - 自动检测模式
// ========================================
// 支持所有访问方式：本地 / 局域网 / 公网 / 云端部署
// 扫码后无拦截页，直接进入操作界面
// ========================================

(function() {
  var urlParams = new URLSearchParams(window.location.search);
  var forcedApi = urlParams.get('api');

  if (forcedApi) {
    // 手动指定API地址
    window.APP_CONFIG = { API_URL: forcedApi };
  } else if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    // 本地访问
    window.APP_CONFIG = { API_URL: '' };
  } else if (/^\d+\.\d+\.\d+\.\d+$/.test(window.location.hostname)) {
    // 局域网IP访问
    window.APP_CONFIG = { API_URL: '' };
  } else if (
    // 云端平台域名（全部同源访问，无拦截页）
    /\.onrender\.com$/.test(window.location.hostname) ||   // Render.com
    /\.railway\.app$/.test(window.location.hostname) ||     // Railway.app
    /\.fly\.dev$/.test(window.location.hostname) ||         // Fly.io
    /\.vercel\.app$/.test(window.location.hostname) ||      // Vercel
    /\.netlify\.app$/.test(window.location.hostname) ||     // Netlify
    /\.zeabur\.app$/.test(window.location.hostname) ||      // Zeabur
    /\.loca\.lt$/.test(window.location.hostname) ||         // localtunnel
    /\.pinggy\.(net|free\.link)$/.test(window.location.hostname)  // pinggy
  ) {
    window.APP_CONFIG = { API_URL: '' };
  } else {
    // 其他情况：回退到空字符串（大多数云部署也是同源的）
    window.APP_CONFIG = { API_URL: '' };
  }
})();
