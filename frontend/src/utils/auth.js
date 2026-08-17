export function getAuthHeaders() {
  const initData = window.Telegram?.WebApp?.initData || '';
  const headers = {
    'Content-Type': 'application/json',
    'ngrok-skip-browser-warning': '69420'
  };
  if (initData) {
    headers['Authorization'] = `Bearer ${initData}`;
  }
  return headers;
}
