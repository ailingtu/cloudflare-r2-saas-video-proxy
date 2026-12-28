/**
 * Cloudflare Worker: R2 零拷贝流式透传（配合 Cloudflare for SaaS + O2O 橙云边缘缓存）
 *
 * 设计约束：
 * 1. 不使用 caches.default，不调用 response.clone()，不把大视频读进内存（避免 128MB 内存背压与命中反而变慢）。
 * 2. 原生支持 HEAD 与 Range (206 Partial Content)，适配 TikTok PULL_FROM_URL 与视频元信息探测。
 * 3. 成功响应返回 Cache-Control: public, max-age=86400，让上层平台方 O2O 边缘缓存直接接管后续命中；
 *    404 响应显式返回 Cache-Control: no-store，避免文件尚未上传时误缓存 404。
 *
 * 绑定要求：
 * - R2 存储桶变量名：VIDEO_BUCKET（如在控制台改为其它名字，同步替换下面的 env.VIDEO_BUCKET）
 */
const NOT_FOUND_HEADERS = { "Cache-Control": "no-store" };

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);
    let key;
    try {
      key = decodeURIComponent(url.pathname.slice(1));
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    if (!key) {
      return new Response("Not Found", { status: 404, headers: NOT_FOUND_HEADERS });
    }

    // 1. HEAD 请求仅查对象元数据，不打开正文流
    if (request.method === "HEAD") {
      const head = await env.VIDEO_BUCKET.head(key);
      if (!head) {
        return new Response("Not Found", { status: 404, headers: NOT_FOUND_HEADERS });
      }
      const headers = new Headers();
      head.writeHttpMetadata(headers);
      if (!headers.has("Content-Type") && key.toLowerCase().endsWith(".mp4")) {
        headers.set("Content-Type", "video/mp4");
      }
      headers.set("ETag", head.httpEtag);
      headers.set("Accept-Ranges", "bytes");
      headers.set("Content-Length", String(head.size));
      headers.set("Cache-Control", "public, max-age=86400");
      return new Response(null, { status: 200, headers });
    }

    // 2. GET 请求直接透传 Range 到 R2，零缓冲流式返回
    const rangeHeader = request.headers.get("range");
    const object = await env.VIDEO_BUCKET.get(
      key,
      rangeHeader ? { range: request.headers } : undefined
    );
    if (!object) {
      return new Response("Not Found", { status: 404, headers: NOT_FOUND_HEADERS });
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    if (!headers.has("Content-Type") && key.toLowerCase().endsWith(".mp4")) {
      headers.set("Content-Type", "video/mp4");
    }
    headers.set("ETag", object.httpEtag);
    headers.set("Accept-Ranges", "bytes");
    // 关键：禁止返回 private / no-store，否则平台方 O2O 边缘缓存无法生效
    headers.set("Cache-Control", "public, max-age=86400");

    // 3. 正确返回 206 Partial Content（支持 Range 探测与断点续传）
    if (rangeHeader && object.range && object.size > 0) {
      let start = 0;
      let length = object.size;
      if ("offset" in object.range && object.range.offset !== undefined) {
        start = object.range.offset;
        length = object.range.length ?? object.size - start;
      } else if ("suffix" in object.range && object.range.suffix !== undefined) {
        length = Math.min(object.range.suffix, object.size);
        start = object.size - length;
      }
      if (length > 0) {
        const end = start + length - 1;
        headers.set("Content-Range", `bytes ${start}-${end}/${object.size}`);
        headers.set("Content-Length", String(length));
        return new Response(object.body, { status: 206, headers });
      }
    }

    headers.set("Content-Length", String(object.size));
    return new Response(object.body, { status: 200, headers });
  },
};
