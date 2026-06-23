// API Configuration - 自动检测模式
// ========================================
// 留空 = 自动使用当前浏览器地址（推荐）
// 只有当页面和API不在同一台服务器时才需要手动填写
// 例如：HTML部署在CloudStudio等静态托管，API在本地服务器
// ========================================

(function() {
  // 如果URL参数中有 api=xxx，使用指定的API地址
  var urlParams = new URLSearchParams(window.location.search);
  var forcedApi = urlParams.get('api');

  if (forcedApi) {
    // 手动指定（用于CloudStudio等跨域场景）
    window.APP_CONFIG = { API_URL: forcedApi };
  } else if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    // 本地访问：使用空字符串（同源）
    window.APP_CONFIG = { API_URL: '' };
  } else if (window.location.hostname.match(/^\d+\.\d+\.\d+\.\d+$/)) {
    // 局域网IP访问：使用同源
    window.APP_CONFIG = { API_URL: '' };
  } else if (window.location.hostname.endsWith('.loca.lt')) {
    // localtunnel公网访问：使用同源
    window.APP_CONFIG = { API_URL: '' };
  } else if (window.location.hostname.endsWith('.free.pinggy.net') || window.location.hostname.endsWith('.pinggy-free.link')) {
    // pinggy公网隧道：使用同源
    window.APP_CONFIG = { API_URL: '' };
  } else {
    // 其他情况（如CloudStudio等静态托管）：需要手动配置
    // 方式1：访问时带上 ?api=https://thick-parks-dance.loca.lt
    // 方式2：修改下面的URL为你的服务器公网地址
    window.APP_CONFIG = {
      API_URL: 'http://192.168.5.32:3000'
    };
  }
})();
