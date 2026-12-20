// Node 24. Each key is a video in the current catalog, including unavailable counters.
import { readFile, writeFile, rename } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

export const platforms = ["youtube", "niconico", "bilibili"];
const patterns = {
  youtube: /^[A-Za-z0-9_-]{11}$/,
  niconico: /^(?:sm|nm|so|ss)?\d+$/,
  bilibili: /^(?:BV[A-Za-z0-9]{10}|\d+)$/,
};
export const isVideo = (k, id) =>
  typeof id === "string" && patterns[k].test(id);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const numeric = (s) =>
  typeof s === "string" && /^\d+$/.test(s) ? Number(s) : null;
export function cleanRow(row) {
  if (!count(row?.views) || !/^\d{4}-\d\d-\d\d$/.test(row.checked)) return null;
  const result = { views: row.views, checked: row.checked };
  if (
    ["NicoNico Snapshot", "Moegirl BilibiliCount", "YouTube Data API"].includes(
      row.source,
    )
  )
    result.source = row.source;
  return result;
}

async function request(url, headers = {}) {
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(12000),
    redirect: "error",
  });
  if (!res.ok)
    throw Object.assign(Error("HTTP " + res.status), { status: res.status });
  return res;
}

export async function lookup(k, ids, key) {
  const [id] = ids;
  if (k === "youtube" && key) {
    const q = new URLSearchParams({
      part: "statistics",
      id: ids.join(","),
      fields: "items(id,statistics(viewCount))",
    });
    const body = await (
      await request("https://www.googleapis.com/youtube/v3/videos?" + q, {
        "X-Goog-Api-Key": key,
      })
    ).json();
    return body.items.map((item) => [
      item.id,
      numeric(item.statistics?.viewCount),
    ]);
  }
  if (k === "niconico") {
    const xml = await (
      await request("https://ext.nicovideo.jp/api/getthumbinfo/" + id)
    ).text();
    if (!xml.includes("<video_id>" + id + "</video_id>")) return [];
    return [
      [id, numeric(xml.match(/<view_counter>(\d+)<\/view_counter>/)?.[1])],
    ];
  }
  if (k === "bilibili") {
    const field = id.startsWith("BV") ? "bvid" : "aid";
    const body = await (
      await request(
        "https://api.bilibili.com/x/web-interface/view?" + field + "=" + id,
      )
    ).json();
    if (body.code !== 0 || String(body.data?.[field]) !== id) return [];
    return [[id, body.data.stat?.view]];
  }
  // Keyless fallback. Never read counters from recommendations or login pages.
  const html = await (
    await request("https://www.youtube.com/watch?v=" + id)
  ).text();
  const match = html.match(
    /var ytInitialPlayerResponse\s*=\s*(\{.*?\})\s*;\s*(?:<\/script>|var |window\.)/s,
  );
  if (!match) return [];
  const player = JSON.parse(match[1]);
  if (
    player.playabilityStatus?.status !== "OK" ||
    player.videoDetails?.videoId !== id
  )
    return [];
  return [[id, numeric(player.videoDetails.viewCount)]];
}

export async function refresh(
  data,
  {
    key,
    query = lookup,
    pause = sleep,
    today = new Date().toISOString().slice(0, 10),
  } = {},
) {
  const deadline = Date.now() + 80 * 60 * 1000;
  return Promise.all(
    platforms.map(async (k) => {
      const ids = Object.keys(data[k]);
      if (ids.some((id) => !isVideo(k, id))) throw Error("Invalid ID for " + k);
      const api = k === "youtube" && key;
      const batchSize = api ? 50 : 1;
      let cursor = 0,
        failures = 0,
        updated = 0,
        stopped = false;
      async function worker() {
        while (cursor < ids.length && !stopped && Date.now() < deadline) {
          const batch = ids.slice(cursor, cursor + batchSize);
          cursor += batchSize;
          let valid = 0;
          try {
            const rows = await query(k, batch, api ? key : undefined);
            for (const [id, views] of rows) {
              if (!batch.includes(id) || !count(views)) continue;
              valid++;
              if (data[k][id]?.checked > today) continue;
              data[k][id] = { views, checked: today };
              if (api) data[k][id].source = "YouTube Data API";
              updated++;
            }
          } catch (err) {
            if ([403, 412, 429].includes(err.status)) stopped = true;
          }
          failures = valid ? 0 : failures + 1;
          if (failures >= 12) stopped = true;
          if (cursor < ids.length && !stopped) await pause(api ? 200 : 1000);
        }
      }
      await Promise.all(
        Array.from({ length: k === "bilibili" || api ? 1 : 2 }, worker),
      );
      const level = updated === ids.length ? "" : "::warning::";
      console.log(
        level +
          k +
          " refreshed " +
          updated +
          "/" +
          ids.length +
          "; other entries retained.",
      );
      return updated;
    }),
  );
}

if (import.meta.main) {
  const file = "site/views.json";
  const data = JSON.parse(await readFile(file, "utf8"));
  const results = await refresh(data, { key: process.env.YOUTUBE_API_KEY });
  if (!results.some(Boolean))
    throw Error("No observations retrieved. Keeping the previous deployment.");
  await writeFile(file + ".tmp", JSON.stringify(data, null, 2) + "\n");
  await rename(file + ".tmp", file);
}
