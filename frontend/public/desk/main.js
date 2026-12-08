import { $, list, action, notify } from "./client.js";
import {
  WORKER_KEY,
  boardFor,
  claimDraft,
  emptyDraft,
  handBackDraft,
  loadDraftSlot,
  loadHandovers,
  migrateLegacyDraft,
  saveDraftSlot,
  visibleLogRows,
} from "./handover.js";

// ── 本机日志（IndexedDB） ──
const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("field-notebook-v1", 1);
  request.onupgradeneeded = () =>
    request.result.createObjectStore("observations", { keyPath: "id" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function records() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db
      .transaction("observations")
      .objectStore("observations")
      .getAll();
    request.onsuccess = () =>
      resolve(
        request.result.sort((a, b) => b.created.localeCompare(a.created)),
      );
    request.onerror = () => reject(request.error);
  });
}

async function store(row) {
  const db = await database;
  await new Promise((resolve, reject) => {
    const tx = db.transaction("observations", "readwrite");
    tx.objectStore("observations").put(row);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
  });
}

// ── 班次身份：共用手机按人分槽存草稿 ──
function loadWorker() {
  try {
    const parsed = JSON.parse(localStorage.getItem(WORKER_KEY) || "null");
    if (parsed && typeof parsed.name === "string" && parsed.name.trim()) {
      return { name: parsed.name.trim(), shift: String(parsed.shift || "") };
    }
  } catch {
    // 忽略损坏的身份记录
  }
  return null;
}

let worker = loadWorker();
if (worker) migrateLegacyDraft(localStorage, worker.name);

let draft = worker
  ? loadDraftSlot(localStorage, worker.name) || emptyDraft(worker.name)
  : emptyDraft("");

function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}

// 保存只写本人槽位：即使这次保存迟到（锁屏、换班之后），
// 也只会落回草稿归属人自己的槽位，不会混进别人的稿子。
function saveDraft() {
  if (!draft.owner) return;
  draft.site = $("site").value;
  draft.note = $("note").value;
  draft.updatedAt = new Date().toISOString();
  try {
    saveDraftSlot(localStorage, draft);
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}

function fillForm() {
  $("site").value = draft.site || "";
  $("note").value = draft.note || "";
  $("location").textContent = coordinates(draft.point);
}

function renderWorker() {
  $("worker-current").textContent = worker
    ? `当前记录人：${worker.name}${worker.shift ? `（${worker.shift}）` : ""}。草稿与日志按人归属，换班请让下一班在此登记。`
    : "共用设备尚未登记班次身份，请先登记再开始记录。";
  $("draft-owner").textContent = worker
    ? `当前草稿归属：${worker.name} · 未交出的文字与定位仅本人可改`
    : "登记班次身份后才能填写观察";
  const locked = !worker;
  for (const id of [
    "site",
    "note",
    "locate",
    "save",
    "shared-note",
    "handback",
    "claim-code",
    "claim",
  ]) {
    $(id).disabled = locked;
  }
}

$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);

// ── 登记 / 换班 ──
action($("worker-form"), "submit", async () => {
  const name = $("worker-name").value.trim();
  const shift = $("worker-shift").value.trim();
  if (!name) throw new Error("请填写姓名或工号");
  if (worker && worker.name === name && worker.shift === shift) {
    notify("班次身份未变化，继续当前草稿");
    return;
  }
  saveDraft(); // 旧身份的草稿先落回本人槽位
  worker = { name, shift };
  localStorage.setItem(WORKER_KEY, JSON.stringify(worker));
  migrateLegacyDraft(localStorage, name);
  draft = loadDraftSlot(localStorage, name) || emptyDraft(name);
  fillForm();
  renderWorker();
  await refresh();
  renderBoard();
  notify(`已切换到 ${name}，只能看到并改动本人草稿与日志`);
});

// ── 定位：只写当前本人草稿 ──
action($("locate"), "click", async () => {
  if (!worker) throw new Error("请先登记班次身份");
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = draft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  // 等待定位期间若已换班或领取了别的草稿，这次定位不夹带过去
  if (activeDraft !== draft) return;
  draft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  $("location").textContent = coordinates(draft.point);
  saveDraft();
  notify("定位已加入草稿");
});

// ── 本机日志：只看当前记录人保存的记录 ──
async function refresh() {
  const mine = visibleLogRows(await records(), worker ? worker.name : "");
  list(
    mine,
    (el, row) => {
      const title = document.createElement("strong"),
        text = document.createElement("p"),
        meta = document.createElement("small");
      title.textContent = row.site;
      text.textContent = row.note;
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${coordinates(row.point)} · 记录人 ${row.owner || "早期未署名"}`;
      el.append(title, text, meta);
    },
    "本机尚无当前班次的观察记录。",
  );
}

// ── 保存到本机：归入当前记录人的日志 ──
action($("form"), "submit", async () => {
  if (!worker) throw new Error("请先登记班次身份");
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  await store({
    ...draft,
    shift: worker.shift || "",
    created: new Date().toISOString(),
  });
  draft = emptyDraft(worker.name);
  saveDraftSlot(localStorage, draft);
  $("form").reset();
  $("location").textContent = coordinates(null);
  await refresh();
  notify("已保存在这台设备");
});

// ── 交还草稿：锁定本人草稿，生成交还号 ──
action($("handback"), "click", async () => {
  if (!worker) throw new Error("请先登记班次身份");
  saveDraft(); // 锁屏前补上的最后一句话也一并交还
  const result = handBackDraft(localStorage, {
    owner: worker.name,
    shift: worker.shift || "",
    sharedNote: $("shared-note").value,
  });
  if (!result.ok) throw new Error(result.message);
  draft = emptyDraft(worker.name);
  fillForm();
  $("shared-note").value = "";
  renderBoard();
  notify(`草稿已锁定交还，领取号 ${result.code}，请转告接班人员`);
});

// ── 领取草稿：凭领取号续写，重复提交不生效 ──
action($("claim-form"), "submit", async () => {
  if (!worker) throw new Error("请先登记班次身份再领取");
  saveDraft(); // 先把自己手头的草稿落回本人槽位，再校验能否领取
  const result = claimDraft(localStorage, {
    code: $("claim-code").value,
    claimer: worker.name,
  });
  if (!result.ok) throw new Error(result.message);
  draft = result.draft;
  fillForm();
  $("claim-code").value = "";
  renderBoard();
  notify(result.message);
});

// ── 交班待办：只公开交班说明与归属状态 ──
function renderBoard() {
  const items = boardFor(loadHandovers(localStorage));
  const nodes = items.map((item) => {
    const article = document.createElement("article");
    const head = document.createElement("strong");
    const tag = document.createElement("span");
    const note = document.createElement("p");
    const meta = document.createElement("small");
    const rights = document.createElement("small");
    tag.className = item.status === "待领取" ? "tag tag-pending" : "tag tag-claimed";
    tag.textContent = item.status;
    head.append(`${item.owner} 交还的观察草稿 `, tag);
    note.textContent = `交班说明：${item.sharedNote}`;
    meta.textContent =
      `领取号 ${item.code} · 交还于 ${new Date(item.handedAt).toLocaleString()}` +
      (item.claimedAt
        ? ` · 由 ${item.claimedBy} 领取于 ${new Date(item.claimedAt).toLocaleString()}`
        : "");
    rights.textContent =
      item.status === "待领取"
        ? "当前无人可改：交出人已锁定，待接班凭领取号续写"
        : `当前可编辑：${item.editableBy}（以接班人身份续写并独立保存日志）`;
    article.append(head, note, meta, rights);
    return article;
  });
  $("board").replaceChildren(
    ...(nodes.length ? nodes : ["暂无交班待领取的草稿。"]),
  );
}

// ── 导出：只导出当前记录人的日志 ──
action($("export"), "click", async () => {
  if (!worker) throw new Error("请先登记班次身份再导出");
  const mine = visibleLogRows(await records(), worker.name);
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(mine, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = `field-notebook-${worker.name.replace(/[\\/:*?"<>|]/g, "_")}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

// ── 初始化 ──
if (worker) {
  $("worker-name").value = worker.name;
  $("worker-shift").value = worker.shift || "";
}
renderWorker();
fillForm();
renderBoard();
refresh().catch((e) => notify(e.message, true));
if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
