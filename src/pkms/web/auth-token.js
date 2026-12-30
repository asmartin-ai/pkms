(function () {
  const AUTH_CACHE = "pkms-auth";
  const TOKEN_PATH = "/__token";

  async function storedToken(cachesApi) {
    if (!cachesApi) return "";

    try {
      const cache = await cachesApi.open(AUTH_CACHE);
      const hit = await cache.match(TOKEN_PATH);

      if (!hit) return "";

      return (await hit.text()).trim();
    } catch {
      return "";
    }
  }

  async function resolve(search, cachesApi, validate) {
    const fromUrl = new URLSearchParams(search).get("token");
    const stored = await storedToken(cachesApi);

    if (!fromUrl) return stored;

    if (!stored || fromUrl === stored) return fromUrl;

    if (validate) {
      try {
        if (await validate(fromUrl)) return fromUrl;
      } catch {}
    }

    return stored;
  }

  window.pkmsToken = {
    AUTH_CACHE: AUTH_CACHE,
    TOKEN_PATH: TOKEN_PATH,
    resolve: resolve,
    storedToken: storedToken,
  };
})();
