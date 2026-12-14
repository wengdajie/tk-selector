// Node 测试客户端没有浏览器 Cookie 容器，按站点和账号分别保存会话。
const cookies = new Map();
export async function fetch(url, options = {}) {
  const { origin, pathname } = new URL(url);
  const headers = new Headers(options.headers);
  const uid = headers.get('x-user-id');
  const cookie = uid && cookies.get(origin + '/' + uid);
  if (cookie) headers.set('cookie', cookie);
  const response = await globalThis.fetch(url, { ...options, headers });
  const setCookie = response.headers.get('set-cookie');
  if (response.ok && setCookie) {
    const id = ['/api/login', '/api/users'].includes(pathname)
      ? (await response.clone().json()).user.id : uid;
    cookies.set(origin + '/' + id, setCookie.split(';')[0]);
  }
  return response;
}
