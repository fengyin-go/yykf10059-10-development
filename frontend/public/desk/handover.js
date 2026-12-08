// 交班待领取草稿：交还、领取、权限核验的纯逻辑。
// 不依赖 DOM，storage 传入 localStorage 或兼容接口即可，便于单测。

export const HANDOVER_KEY = "field-notebook-handovers";
export const WORKER_KEY = "field-notebook-worker";
const LEGACY_DRAFT_KEY = "field-notebook-draft";

// 草稿按归属人分槽：同一台共用手机上两班草稿并存，互不夹带。
export function draftKeyFor(owner) {
  return `field-notebook-draft:${owner}`;
}

export function emptyDraft(owner) {
  return {
    id: crypto.randomUUID(),
    owner,
    site: "",
    note: "",
    point: null,
    updatedAt: "",
  };
}

export function loadDraftSlot(storage, owner) {
  if (!owner) return null;
  try {
    const raw = storage.getItem(draftKeyFor(owner));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // 归属核验：槽位内容必须属于这个人，否则视为空槽
    if (!parsed || parsed.owner !== owner) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveDraftSlot(storage, draft) {
  if (!draft || !draft.owner) return;
  storage.setItem(draftKeyFor(draft.owner), JSON.stringify(draft));
}

export function draftHasContent(draft) {
  return Boolean(
    draft && ((draft.site || "").trim() || (draft.note || "").trim()),
  );
}

// 旧版本全机共用一个草稿槽：首次登记身份后并入本人槽位，避免夹带给下一班。
export function migrateLegacyDraft(storage, owner) {
  const raw = storage.getItem(LEGACY_DRAFT_KEY);
  if (!raw) return;
  storage.removeItem(LEGACY_DRAFT_KEY);
  if (loadDraftSlot(storage, owner)) return; // 本人槽位已有内容，不覆盖
  try {
    const legacy = JSON.parse(raw);
    const merged = emptyDraft(owner);
    merged.site = String(legacy.site || "");
    merged.note = String(legacy.note || "");
    merged.point = legacy.point || null;
    saveDraftSlot(storage, merged);
  } catch {
    // 旧草稿损坏则放弃迁移
  }
}

export function loadHandovers(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(HANDOVER_KEY) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveHandovers(storage, records) {
  storage.setItem(HANDOVER_KEY, JSON.stringify(records));
}

// 领取号字母表：去掉易混淆的 0/O、1/I/L
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function generateCode(records, random = Math.random) {
  const used = new Set(records.map((r) => r.code));
  for (;;) {
    let code = "";
    for (let i = 0; i < 6; i += 1) {
      code += CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length)];
    }
    if (!used.has(code)) return code;
  }
}

// 交还：把本人当前草稿锁进待领取区并生成交还号。
// 交出后本人槽位立即清空——尚未交出的文字才归本人改，交出的对所有人锁定。
export function handBackDraft(
  storage,
  { owner, shift = "", sharedNote = "", now = new Date().toISOString() },
) {
  if (!owner) return { ok: false, message: "请先登记班次身份" };
  const draft = loadDraftSlot(storage, owner);
  if (!draftHasContent(draft)) {
    return { ok: false, message: "当前没有可交还的草稿内容" };
  }
  if (!sharedNote.trim()) {
    return { ok: false, message: "请填写交班说明，接班班次只能看到这段文字" };
  }
  const records = loadHandovers(storage);
  const code = generateCode(records);
  const record = {
    code,
    owner,
    shift,
    sharedNote: sharedNote.trim(),
    status: "待领取",
    handedAt: now,
    claimedBy: "",
    claimedAt: "",
    draft: {
      ...draft,
      owner,
      site: draft.site || "",
      note: draft.note || "",
      point: draft.point || null,
    },
  };
  saveHandovers(storage, [record, ...records]);
  saveDraftSlot(storage, emptyDraft(owner));
  return { ok: true, code, record, message: `草稿已交还，领取号 ${code}` };
}

// 领取：按领取号把草稿转给接班人续写。
// 核验实际归属：本人不能领自己交还的；重复提交同一交还号只生效一次；
// 临时顶班人凭号也只能拿到这一份，碰不到交出人其他的未交笔记。
export function claimDraft(
  storage,
  { code, claimer, now = new Date().toISOString() },
) {
  if (!claimer) return { ok: false, message: "请先登记班次身份再领取" };
  const normalized = (code || "").trim().toUpperCase();
  if (!normalized) return { ok: false, message: "请输入领取号" };
  const records = loadHandovers(storage);
  const record = records.find((r) => r.code === normalized);
  if (!record) {
    return { ok: false, message: "没有找到这个领取号，请核对后再试" };
  }
  if (record.status === "已领取") {
    return {
      ok: false,
      duplicate: true,
      record,
      message: `领取号 ${normalized} 已由 ${record.claimedBy} 领取，重复提交不再生效`,
    };
  }
  if (record.owner === claimer) {
    return { ok: false, message: "不能领取自己交还的草稿，请由接班班次领取" };
  }
  const current = loadDraftSlot(storage, claimer);
  if (draftHasContent(current)) {
    return {
      ok: false,
      message: "你当前还有未保存的草稿，请先保存到本机或清空后再领取",
    };
  }
  const draft = { ...record.draft, owner: claimer, updatedAt: now };
  saveDraftSlot(storage, draft);
  record.status = "已领取";
  record.claimedBy = claimer;
  record.claimedAt = now;
  saveHandovers(storage, records);
  return {
    ok: true,
    record,
    draft,
    message: `已领取 ${record.owner} 交还的草稿，可以续写`,
  };
}

// 交班待办视图：只公开交班说明与归属状态，不带出草稿正文和定位。
// 恢复页面后，双方凭这份记录确认谁还可以编辑哪份观察。
export function boardFor(records) {
  return records.map((r) => ({
    code: r.code,
    owner: r.owner,
    shift: r.shift || "",
    sharedNote: r.sharedNote,
    status: r.status,
    handedAt: r.handedAt,
    claimedBy: r.claimedBy || "",
    claimedAt: r.claimedAt || "",
    editableBy: r.status === "已领取" ? r.claimedBy : "",
  }));
}

// 本机日志可见性：每人只看自己保存的记录，交还前乙的笔记不出现在甲的日志里。
// 功能上线前的早期记录没有归属，全员可见并标注“早期未署名”。
export function visibleLogRows(rows, viewer) {
  return rows.filter((row) => !row.owner || row.owner === viewer);
}
