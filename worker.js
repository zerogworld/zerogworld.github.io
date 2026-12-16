// 邮箱跟进 Discord 助手 — Cloudflare Worker
//
// 路由：
//   POST /ingest        Make 场景一推送跟进事项，Worker 在 Discord 频道发带按钮的卡片
//   POST /interactions  Discord Interactions 端点（按钮点击、Modal 提交）
//   GET  /              健康检查
//
// 秘密只走环境变量（wrangler secret put），代码里不写死任何 token：
//   DISCORD_TOKEN       Discord Bot Token
//   INGEST_SECRET       /ingest 请求头 X-Ingest-Secret 的校验值
//   MAKE_REPLY_WEBHOOK  Make 场景二的 webhook URL
//   GROQ_API_KEY        Groq 钥匙，「让 AI 改」重写草稿时用
// 非秘密变量（wrangler.toml [vars]）：
//   DISCORD_APP_ID / DISCORD_PUBLIC_KEY / DISCORD_CHANNEL_ID
//   OWNER_USER_ID       你自己的 Discord 用户 ID，按钮只认这个人
// KV binding：STATE

const DISCORD_API = "https://discord.com/api/v10";

// ---------- 工具 ----------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return bytes;
}

// 原邮件 ID 很长，按钮 custom_id 上限 100 字符，所以用哈希短键存 KV
async function shortKey(messageId) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(String(messageId))
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
}

function truncate(text, max) {
  const s = String(text ?? "");
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function timingSafeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a ?? ""));
  const eb = new TextEncoder().encode(String(b ?? ""));
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

// ---------- 卡片 ----------

const PRIORITY_COLOR = { "高": 0xe74c3c, "中": 0xf39c12, "低": 0x2ecc71 };

function buildEmbed(state, statusNote) {
  const fields = [
    { name: "优先级", value: truncate(state.priority || "中", 100), inline: true },
    { name: "发件人", value: truncate(state.sender || "（未知）", 200), inline: true },
    { name: "主题", value: truncate(state.subject || "（无主题）", 300) },
  ];
  if (state.deadline) {
    fields.push({ name: "截止", value: truncate(state.deadline, 200), inline: true });
  }
  fields.push({
    name: "回复草稿",
    value: truncate(state.draft || "（无草稿）", 1000),
  });
  const embed = {
    title: "邮箱跟进",
    description: truncate(state.summary || "", 1000),
    color: PRIORITY_COLOR[state.priority] ?? 0x3498db,
    fields,
  };
  if (statusNote) embed.footer = { text: statusNote };
  return embed;
}

function buildButtons(key) {
  return [
    {
      type: 1, // Action Row
      components: [
        { type: 2, style: 3, label: "按草稿发", custom_id: `send:${key}` },
        { type: 2, style: 1, label: "让 AI 改", custom_id: `ai:${key}` },
        { type: 2, style: 1, label: "改一下再发", custom_id: `edit:${key}` },
        { type: 2, style: 2, label: "忽略", custom_id: `ignore:${key}` },
        { type: 2, style: 2, label: "稍后提醒", custom_id: `snooze:${key}` },
      ],
    },
  ];
}

async function discordFetch(env, path, options = {}) {
  return fetch(`${DISCORD_API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bot ${env.DISCORD_TOKEN}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
}

// ---------- POST /ingest ----------

async function handleIngest(request, env) {
  if (!timingSafeEqual(request.headers.get("X-Ingest-Secret"), env.INGEST_SECRET)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid json" }, 400);
  }
  const { message_id, sender, subject, priority, summary, deadline, draft } = body;
  if (!message_id) return json({ ok: false, error: "message_id required" }, 400);

  const key = await shortKey(message_id);

  // 防重复发卡：同一封邮件只发一张卡
  const existing = await env.STATE.get(`msg:${key}`);
  if (existing) return json({ ok: true, duplicate: true });

  const state = {
    message_id: String(message_id),
    sender: sender || "",
    subject: subject || "",
    priority: priority || "中",
    summary: summary || "",
    deadline: deadline || "",
    draft: draft || "",
    status: "pending",
    created_at: new Date().toISOString(),
  };

  const res = await discordFetch(env, `/channels/${env.DISCORD_CHANNEL_ID}/messages`, {
    method: "POST",
    body: JSON.stringify({
      embeds: [buildEmbed(state)],
      components: buildButtons(key),
    }),
  });
  if (!res.ok) {
    const detail = await res.text();
    return json({ ok: false, error: "discord post failed", detail }, 502);
  }
  const msg = await res.json();
  state.discord_message_id = msg.id;
  // KV 保留 30 天，足够覆盖跟进周期
  await env.STATE.put(`msg:${key}`, JSON.stringify(state), {
    expirationTtl: 60 * 60 * 24 * 30,
  });
  return json({ ok: true, key });
}

// ---------- Discord Interactions ----------

async function verifyDiscordSignature(request, env, rawBody) {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  if (!signature || !timestamp) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(env.DISCORD_PUBLIC_KEY),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      "Ed25519",
      key,
      hexToBytes(signature),
      new TextEncoder().encode(timestamp + rawBody)
    );
  } catch {
    return false;
  }
}

// 更新原卡片（交互的 @original 消息），用 interaction token，不需要 Bot Token
async function updateOriginalCard(env, interaction, state, statusNote, keepButtons, key) {
  const payload = {
    embeds: [buildEmbed(state, statusNote)],
    components: keepButtons ? buildButtons(key) : [],
  };
  await fetch(
    `${DISCORD_API}/webhooks/${env.DISCORD_APP_ID}/${interaction.token}/messages/@original`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
}

// 把回复交给 Make 场景二发出。草稿绝不自动发送，只在用户点击后调用这里。
async function sendReply(env, state, replyText) {
  const res = await fetch(env.MAKE_REPLY_WEBHOOK, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message_id: state.message_id, reply_text: replyText }),
  });
  return res.ok;
}

async function handleSend(env, interaction, key, replyText) {
  const raw = await env.STATE.get(`msg:${key}`);
  if (!raw) return;
  const state = JSON.parse(raw);
  if (state.status === "sent") {
    await updateOriginalCard(env, interaction, state, "已发送（重复点击已忽略）", false, key);
    return;
  }
  const ok = await sendReply(env, state, replyText);
  if (ok) {
    state.draft = replyText;
    state.status = "sent";
    state.sent_at = new Date().toISOString();
    await env.STATE.put(`msg:${key}`, JSON.stringify(state), {
      expirationTtl: 60 * 60 * 24 * 30,
    });
    await updateOriginalCard(env, interaction, state, "已发送", false, key);
  } else {
    // 发送失败保留按钮，让用户重试
    await updateOriginalCard(env, interaction, state, "发送失败，请重试", true, key);
  }
}

// 按钮只认本人：OWNER_USER_ID 没填时不拦截，填了就只放行这个人
function isOwner(env, interaction) {
  if (!env.OWNER_USER_ID) return true;
  const uid = interaction.member?.user?.id || interaction.user?.id || "";
  return String(uid) === String(env.OWNER_USER_ID);
}

// 「让 AI 改」：按用户一句话要求重写草稿。只改草稿，绝不发送。
// 成功返回新草稿，失败返回 null，调用方保留原草稿不动。
async function rewriteDraftWithGroq(env, state, instruction) {
  if (!env.GROQ_API_KEY) return null;
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b",
        temperature: 0.3,
        max_tokens: 1000,
        messages: [
          {
            role: "system",
            content:
              "你是邮件回复草稿的改稿助手。按用户的要求改写草稿，只输出改好的草稿正文，不要解释，不要加引号或代码块。" +
              "保持和原草稿相同的语言，语气简洁礼貌。" +
              "不编造原草稿和要求里都没有的价格、日期和承诺；要求里给了具体数字就用那个数字，没给的占位原样保留。" +
              "涉及数量、单价、总价时先算一遍再写，算不准就不写总价只写单价；价格必须带币种，要求没说币种就沿用原草稿的，原草稿也没有就写美元。",
          },
          {
            role: "user",
            content:
              `原邮件主题：${state.subject || ""}\n` +
              `邮件要点：${state.summary || ""}\n` +
              `现在的草稿：\n${state.draft || ""}\n\n` +
              `我的修改要求：${instruction}`,
          },
        ],
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    let text = String(data.choices?.[0]?.message?.content ?? "").trim();
    // 模型偶尔会把正文包进代码块，剥掉外壳
    text = text.replace(/^```[a-zA-Z]*\n?/, "").replace(/\n?```$/, "").trim();
    return text || null;
  } catch {
    return null;
  }
}

async function handleAiRewrite(env, interaction, key, instruction) {
  const raw = await env.STATE.get(`msg:${key}`);
  if (!raw) return;
  const state = JSON.parse(raw);
  if (state.status === "sent") {
    await updateOriginalCard(env, interaction, state, "已发送，不能再改", false, key);
    return;
  }
  const newDraft = await rewriteDraftWithGroq(env, state, instruction);
  if (!newDraft) {
    // 改失败：原草稿一个字不动，按钮保留，可重试或自己改
    await updateOriginalCard(
      env, interaction, state,
      "AI 改失败，原草稿没动。可以再点一次「让 AI 改」，或点「改一下再发」自己改",
      true, key
    );
    return;
  }
  state.draft = newDraft;
  state.status = "pending";
  state.ai_rewrites = (state.ai_rewrites || 0) + 1;
  await env.STATE.put(`msg:${key}`, JSON.stringify(state), {
    expirationTtl: 60 * 60 * 24 * 30,
  });
  await updateOriginalCard(
    env, interaction, state,
    "AI 已按要求改好。读一遍，没问题再点「按草稿发」",
    true, key
  );
}

async function handleInteractions(request, env, ctx) {
  const rawBody = await request.text();
  if (!(await verifyDiscordSignature(request, env, rawBody))) {
    return new Response("invalid request signature", { status: 401 });
  }
  const interaction = JSON.parse(rawBody);

  // PING -> PONG（Discord 后台保存 Interactions Endpoint URL 时会发）
  if (interaction.type === 1) return json({ type: 1 });

  // 按钮和弹窗只认本人，其他人点了直接拒绝
  if (!isOwner(env, interaction)) {
    return json({
      type: 4,
      data: { content: "这个按钮只有主人能点。", flags: 64 },
    });
  }

  // 按钮点击
  if (interaction.type === 3) {
    const [action, key] = String(interaction.data.custom_id).split(":");
    const raw = await env.STATE.get(`msg:${key}`);
    if (!raw) {
      return json({
        type: 4,
        data: { content: "这张卡片的状态已过期。", flags: 64 },
      });
    }
    const state = JSON.parse(raw);

    if (action === "ai") {
      // 弹 Modal，输入一句话修改要求。手机上可用键盘语音输入转文字。
      return json({
        type: 9,
        data: {
          custom_id: `aimodal:${key}`,
          title: "让 AI 改草稿",
          components: [
            {
              type: 1,
              components: [
                {
                  type: 4, // Text Input
                  custom_id: "ai_instruction",
                  label: "一句话说清怎么改",
                  style: 2, // Paragraph
                  placeholder: "比如：价格改 12 块，交期两周，语气再客气一点",
                  required: true,
                  max_length: 500,
                },
              ],
            },
          ],
        },
      });
    }

    if (action === "edit") {
      // 弹 Modal，预填草稿
      return json({
        type: 9,
        data: {
          custom_id: `editmodal:${key}`,
          title: "改一下再发",
          components: [
            {
              type: 1,
              components: [
                {
                  type: 4, // Text Input
                  custom_id: "reply_text",
                  label: "回复内容",
                  style: 2, // Paragraph
                  value: truncate(state.draft || "", 4000),
                  required: true,
                },
              ],
            },
          ],
        },
      });
    }

    if (action === "ignore") {
      state.status = "ignored";
      ctx.waitUntil(
        env.STATE.put(`msg:${key}`, JSON.stringify(state), {
          expirationTtl: 60 * 60 * 24 * 30,
        })
      );
      return json({
        type: 7, // UPDATE_MESSAGE
        data: { embeds: [buildEmbed(state, "已忽略")], components: [] },
      });
    }

    if (action === "snooze") {
      // 简单实现：只在卡片上标注并保留按钮，不会自动再提醒。
      // 要真提醒需另加 Cron Trigger 扫 KV 里的 snoozed 状态，当前版本未做。
      state.status = "snoozed";
      state.snoozed_at = new Date().toISOString();
      ctx.waitUntil(
        env.STATE.put(`msg:${key}`, JSON.stringify(state), {
          expirationTtl: 60 * 60 * 24 * 30,
        })
      );
      return json({
        type: 7,
        data: {
          embeds: [buildEmbed(state, "已标稍后（不会自动再提醒，按钮保留）")],
          components: buildButtons(key),
        },
      });
    }

    if (action === "send") {
      // 先 deferred 回应避开 Discord 3 秒超时，发送在后台完成后再更新卡片
      ctx.waitUntil(handleSend(env, interaction, key, state.draft || ""));
      return json({ type: 6 }); // DEFERRED_UPDATE_MESSAGE
    }
  }

  // Modal 提交
  if (interaction.type === 5) {
    const [modalAction, key] = String(interaction.data.custom_id).split(":");
    const inputText =
      interaction.data.components?.[0]?.components?.[0]?.value ?? "";
    if (modalAction === "aimodal") {
      // 先 deferred 回应避开 3 秒超时，重写在后台完成后再更新卡片
      ctx.waitUntil(handleAiRewrite(env, interaction, key, inputText.trim()));
      return json({ type: 6 });
    }
    ctx.waitUntil(handleSend(env, interaction, key, inputText));
    return json({ type: 6 });
  }

  return json({ type: 4, data: { content: "未支持的操作。", flags: 64 } });
}

// ---------- 入口 ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "email-discord-worker" });
    }
    if (request.method === "POST" && url.pathname === "/ingest") {
      return handleIngest(request, env);
    }
    if (request.method === "POST" && url.pathname === "/interactions") {
      return handleInteractions(request, env, ctx);
    }
    return json({ ok: false, error: "not found" }, 404);
  },
};
