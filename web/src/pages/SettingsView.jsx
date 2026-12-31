import React, { useState, useEffect } from "react";
import {
  Settings as SettingsIcon,
  Save,
  Radio,
  Power,
  KeyRound,
  LogOut,
  Wifi,
  Server,
  SlidersHorizontal,
  Shield,
  Fingerprint,
  Trash2,
} from "lucide-react";
import { api } from "../services/api";
import { usePlayer } from "../context/PlayerContext";

// One page per concern instead of a single long scroll. State lives in the
// parent so switching tabs never discards an unsaved form.
const TABS = [
  { id: "koneksi", label: "Koneksi", icon: Wifi },
  { id: "lavalink", label: "Lavalink", icon: Server },
  { id: "token", label: "Token Bot", icon: Fingerprint },
  { id: "fitur", label: "Fitur", icon: SlidersHorizontal },
  { id: "keamanan", label: "Keamanan", icon: Shield },
];

export default function SettingsView({ onNotification }) {
  const { state } = usePlayer();
  const [tab, setTab] = useState("koneksi");
  const [config, setConfig] = useState({
    guildId: "",
    channelId: "",
    lavaHost: "",
    lavaPort: 80,
    lavaPass: "",
    lavaSecure: false,
    chatRequestsEnabled: false,
    loudnessLeveling: true,
  });

  const [savingPrefs, setSavingPrefs] = useState(false);
  const [savingFitur, setSavingFitur] = useState(false);
  const [savingLavalink, setSavingLavalink] = useState(false);
  // Node cadangan (edit dari UI). Node utama tetap di form di atas; daftar ini
  // adalah fallback koneksi + fallback search, semuanya bisa diubah di sini.
  const [lavaNodes, setLavaNodes] = useState([]);
  const [savingNodes, setSavingNodes] = useState(false);
  const [nodeStatus, setNodeStatus] = useState({});
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [botToken, setBotToken] = useState("");
  const [savingToken, setSavingToken] = useState(false);
  const [tokenInfo, setTokenInfo] = useState({ username: null, pendingRestart: false });
  const [fingerprint, setFingerprint] = useState({ preset: "chrome", userAgent: "", build: "" });
  const [savingFingerprint, setSavingFingerprint] = useState(false);

  useEffect(() => {
    api.getConfig()
      .then((data) => {
        setConfig((prev) => ({ ...prev, ...data }));
        if (data.fingerprint) setFingerprint(data.fingerprint);
        if (Array.isArray(data.lavaNodes)) setLavaNodes(data.lavaNodes.slice(1));
      })
      .catch((e) => onNotification?.("error", e.message));
    // Status connect/disconnect per node — refresh tiap 20 detik.
    const probe = () => api.getLavalinkNodeStatus()
      .then((d) => {
        const m = {};
        for (const s of d.status || []) m[`${s.host}:${s.port}`] = s;
        setNodeStatus(m);
      })
      .catch(() => {});
    probe();
    const t = setInterval(probe, 20000);
    return () => clearInterval(t);
  }, []);

  const handleAddNode = () => {
    setLavaNodes((prev) => [...prev, { name: `cadangan-${prev.length + 2}`, host: "", port: 443, secure: true, hasPassword: false, password: "" }]);
  };

  const handleNodeChange = (i, patch) => {
    setLavaNodes((prev) => prev.map((n, idx) => (idx === i ? { ...n, ...patch } : n)));
  };

  const handleRemoveNode = (i) => {
    setLavaNodes((prev) => prev.filter((_, idx) => idx !== i));
  };

  const handleSaveNodes = async (e) => {
    e?.preventDefault();
    setSavingNodes(true);
    try {
      // Node utama (dari form di atas) + node cadangan dari daftar ini, urut:
      // utama dulu supaya server memakainya sebagai node[0].
      const payload = [
        { name: "main", host: config.lavaHost, port: config.lavaPort, password: config.lavaPass || undefined, secure: config.lavaSecure },
        ...lavaNodes.filter((n) => n.host).map((n) => ({
          name: n.name, host: n.host, port: n.port,
          password: n.password || undefined, secure: n.secure,
        })),
      ];
      const res = await api.saveLavalinkNodes(payload);
      setLavaNodes((res.nodes || []).slice(1).map((n) => ({ ...n, password: "" })));
      onNotification?.("success", "Daftar node Lavalink disimpan");
    } catch (err) {
      onNotification?.("error", err.message);
    } finally {
      setSavingNodes(false);
    }
  };

  const handleSaveFingerprint = async (e) => {
    e?.preventDefault();
    setSavingFingerprint(true);
    try {
      const res = await api.saveFingerprint(fingerprint);
      setFingerprint(res.fingerprint);
      onNotification?.(
        "success",
        `Fingerprint disimpan (${res.applied?.browser} ${res.applied?.browserVersion}). Bot restart untuk login ulang…`
      );
    } catch (err) {
      onNotification?.("error", err.message);
    } finally {
      setSavingFingerprint(false);
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setSavingPrefs(true);
    try {
      // Koneksi never includes Lavalink fields. Saving one must not cycle
      // the node and kill playback (the old combined button did exactly that).
      const res = await api.saveSettings({
        guildId: config.guildId,
        channelId: config.channelId,
      });
      setConfig((prev) => ({ ...prev, ...(res.config || {}), lavaPass: "" }));
      onNotification?.("success", "Koneksi berhasil disimpan");
    } catch (err) {
      onNotification?.("error", err.message);
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleSaveFitur = async (e) => {
    e.preventDefault();
    setSavingFitur(true);
    try {
      const res = await api.saveSettings({
        chatRequestsEnabled: config.chatRequestsEnabled,
        loudnessLeveling: config.loudnessLeveling,
      });
      setConfig((prev) => ({ ...prev, ...(res.config || {}), lavaPass: "" }));
      onNotification?.("success", "Fitur berhasil disimpan");
    } catch (err) {
      onNotification?.("error", err.message);
    } finally {
      setSavingFitur(false);
    }
  };

  const handleSaveLavalink = async (e) => {
    e.preventDefault();
    setSavingLavalink(true);
    try {
      const res = await api.saveSettings({
        lavaHost: config.lavaHost,
        lavaPort: config.lavaPort,
        lavaPass: config.lavaPass,
        lavaSecure: config.lavaSecure,
      });
      setConfig((prev) => ({ ...prev, ...(res.config || {}), lavaPass: "" }));
      onNotification?.(
        "success",
        res.changed
          ? "Pengaturan Lavalink berhasil disimpan. Node diperbarui — putar ulang lagu jika perlu."
          : "Pengaturan Lavalink sudah sesuai, tidak ada perubahan."
      );
    } catch (err) {
      onNotification?.("error", err.message);
    } finally {
      setSavingLavalink(false);
    }
  };

  const handleConnect = async () => {
    try {
      await api.connect();
      onNotification?.("success", "Bot berhasil terhubung ke Voice Channel");
    } catch (e) {
      onNotification?.("error", e.message);
    }
  };

  const handleDisconnect = async () => {
    try {
      await api.disconnect(true);
      onNotification?.("success", "Bot terputus dari Voice Channel");
    } catch (e) {
      onNotification?.("error", e.message);
    }
  };

  const handleChangePassword = async (e) => {
    e?.preventDefault();
    if (!currentPw || !newPw) {
      onNotification?.("error", "Kata sandi saat ini dan yang baru wajib diisi");
      return;
    }
    if (newPw.length < 4) {
      onNotification?.("error", "Kata sandi baru minimal 4 karakter");
      return;
    }
    if (newPw !== confirmPw) {
      onNotification?.("error", "Konfirmasi kata sandi tidak cocok");
      return;
    }
    setPwBusy(true);
    try {
      await api.changePassword(currentPw, newPw);
      onNotification?.("success", "Kata sandi berhasil diperbarui");
      setCurrentPw("");
      setNewPw("");
      setConfirmPw("");
    } catch (err) {
      onNotification?.("error", err.message);
    } finally {
      setPwBusy(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.logout();
      window.location.href = "/login";
    } catch (err) {
      onNotification?.("error", err.message);
    }
  };

  const handleSaveBotToken = async (e) => {
    e?.preventDefault();
    if (!botToken.trim()) {
      onNotification?.("error", "Token Discord tidak boleh kosong");
      return;
    }
    setSavingToken(true);
    try {
      const res = await api.saveBotToken(botToken.trim());
      setBotToken("");
      setTokenInfo({
        username: res.user?.username || null,
        pendingRestart: true,
      });
      onNotification?.(
        "success",
        res.user?.username
          ? `Token valid (@${res.user.username}). Bot restart untuk login ulang…`
          : "Token tersimpan. Bot restart untuk login ulang…"
      );
    } catch (err) {
      onNotification?.("error", err.message);
    } finally {
      setSavingToken(false);
    }
  };

  const handleClearBotToken = async () => {
    setSavingToken(true);
    try {
      await api.clearBotToken();
      setTokenInfo({ username: null, pendingRestart: true });
      onNotification?.("success", "Token Discord dihapus. Bot restart memakai token .env.");
    } catch (err) {
      onNotification?.("error", err.message);
    } finally {
      setSavingToken(false);
    }
  };

  const pwFieldStyle = { width: "100%" };

  // Live status comes from the WebSocket state (`State.connected`), not from a
  // one-off fetch, so a node that drops while the page is open updates here.
  const lavaConfigured = Boolean(config.lavaHost && config.hasLavaPass);
  const lavaConnected = Boolean(state?.connected);
  const lavaTarget = config.lavaHost
    ? `${config.lavaHost}:${config.lavaPort || 2333}`
    : "host belum diisi";
  // Which node actually answered `op: "ready"` — the user's own or a failover.
  const activeNode = state?.activeNode || "";
  const usingFallback = lavaConnected && activeNode && activeNode !== lavaTarget;

  const lavaStatus = lavaConnected
    ? {
        color: usingFallback ? "var(--accent)" : "var(--success)",
        background: usingFallback ? "rgba(255, 107, 0, 0.10)" : "rgba(0, 200, 83, 0.10)",
        border: usingFallback ? "rgba(255, 107, 0, 0.35)" : "rgba(0, 200, 83, 0.35)",
        title: usingFallback ? "Lavalink terhubung (node cadangan)" : "Lavalink terhubung",
        detail: usingFallback
          ? `Node ${lavaTarget} tidak merespons — dipakai node cadangan ${activeNode}. Lagu online tetap dapat diputar.`
          : `Node ${lavaTarget} aktif. Lagu online dapat diputar.`,
      }
    : lavaConfigured
      ? {
          color: "var(--error)",
          background: "rgba(255, 59, 48, 0.10)",
          border: "rgba(255, 59, 48, 0.35)",
          title: "Lavalink tidak terhubung",
          detail: `Node ${lavaTarget} belum merespons. Lagu yang sudah diunduh tetap bisa diputar offline.`,
        }
      : {
          color: "var(--fg-muted)",
          background: "var(--bg-tertiary)",
          border: "var(--border)",
          title: "Lavalink belum dikonfigurasi",
          detail: "Isi host dan password di bawah lalu Simpan Lavalink. Mode offline tetap tersedia.",
        };

  const primaryBtn = {
    padding: "10px 18px",
    background: "var(--accent)",
    color: "#fff",
    borderRadius: "var(--radius-sm)",
    fontWeight: 700,
    fontSize: 13,
    display: "flex",
    alignItems: "center",
    gap: 8,
  };

  return (
    <div className="page-body" style={{ maxWidth: 880 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 20 }}>
        <div style={{
          width: 52,
          height: 52,
          borderRadius: "var(--radius-md)",
          background: "var(--bg-secondary)",
          border: "1px solid var(--border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "var(--accent)",
        }}>
          <SettingsIcon size={26} />
        </div>
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 800 }}>Pengaturan Bot</h1>
          <p style={{ color: "var(--fg-secondary)", fontSize: 13 }}>Konfigurasi Discord Guild & Lavalink Node</p>
        </div>
      </div>

      {/* Sub-tab navigation */}
      <div
        role="tablist"
        style={{
          display: "flex",
          gap: 6,
          flexWrap: "wrap",
          borderBottom: "1px solid var(--border)",
          marginBottom: 24,
        }}
      >
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={active}
              onClick={() => setTab(t.id)}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 7,
                padding: "10px 14px",
                fontSize: 13,
                fontWeight: active ? 700 : 500,
                color: active ? "var(--accent)" : "var(--fg-secondary)",
                borderBottom: active ? "2px solid var(--accent)" : "2px solid transparent",
                marginBottom: -1,
              }}
            >
              <Icon size={15} /> {t.label}
            </button>
          );
        })}
      </div>

      {/* ---------------- Koneksi ---------------- */}
      {tab === "koneksi" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          <div style={{ display: "flex", gap: 12 }}>
            <button onClick={handleConnect} style={{ ...primaryBtn, padding: "10px 20px", fontWeight: 600 }}>
              <Radio size={16} /> Hubungkan ke Voice
            </button>
            <button
              onClick={handleDisconnect}
              style={{
                padding: "10px 20px",
                background: "var(--bg-secondary)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-sm)",
                color: "var(--error)",
                fontSize: 13,
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Power size={16} /> Putuskan Voice
            </button>
          </div>

          <form onSubmit={handleSave} style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div>
              <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Guild ID (Discord Server)</label>
              <input
                type="text"
                value={config.guildId}
                onChange={(e) => setConfig({ ...config, guildId: e.target.value })}
                placeholder="Contoh: 924715578151796767"
                style={{ width: "100%" }}
              />
            </div>

            <div>
              <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Voice Channel ID</label>
              <input
                type="text"
                value={config.channelId}
                onChange={(e) => setConfig({ ...config, channelId: e.target.value })}
                placeholder="Contoh: 1500358290918473748"
                style={{ width: "100%" }}
              />
            </div>

            <div>
              <button
                type="submit"
                disabled={savingPrefs}
                style={{ ...primaryBtn, padding: "12px 28px", opacity: savingPrefs ? 0.6 : 1 }}
              >
                <Save size={18} /> {savingPrefs ? "Menyimpan…" : "Simpan Koneksi"}
              </button>
              <p style={{ color: "var(--fg-muted)", fontSize: 11.5, marginTop: 8 }}>
                Hanya mengubah guild / channel — tidak menyentuh Lavalink dan aman disimpan saat lagu sedang diputar.
              </p>
            </div>
          </form>
        </div>
      )}

      {/* ---------------- Lavalink ---------------- */}
      {tab === "lavalink" && (
        <form onSubmit={handleSaveLavalink}>
          <h2 style={{ fontSize: 16, fontWeight: 700, marginBottom: 14 }}>Konfigurasi Lavalink Node</h2>

          <div
            role="status"
            aria-live="polite"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 10,
              padding: "10px 12px",
              marginBottom: 16,
              borderRadius: "var(--radius-sm)",
              border: `1px solid ${lavaStatus.border}`,
              background: lavaStatus.background,
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 8,
                height: 8,
                borderRadius: "50%",
                marginTop: 6,
                flexShrink: 0,
                background: lavaStatus.color,
              }}
            />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: lavaStatus.color }}>
                Status Lavalink: {lavaStatus.title}
              </div>
              <div style={{ fontSize: 12, color: "var(--fg-secondary)", lineHeight: 1.5 }}>
                {lavaStatus.detail}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: 12, marginBottom: 16 }}>
            <div style={{ flex: 1 }}>
              <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Host Lavalink</label>
              <input
                type="text"
                value={config.lavaHost}
                onChange={(e) => setConfig({ ...config, lavaHost: e.target.value })}
                placeholder="lavalinkv4.serenetia.com"
                style={{ width: "100%" }}
              />
            </div>
            <div style={{ width: 120 }}>
              <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Port</label>
              <input
                type="number"
                value={config.lavaPort}
                onChange={(e) => setConfig({ ...config, lavaPort: Number(e.target.value) })}
                style={{ width: "100%" }}
              />
            </div>
          </div>

          <div style={{ marginBottom: 16 }}>
            <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Password Lavalink</label>
            <input
              type="password"
              value={config.lavaPass}
              onChange={(e) => setConfig({ ...config, lavaPass: e.target.value })}
              placeholder={config.hasLavaPass ? "•••••••• (Tersimpan)" : "Masukkan password"}
              style={{ width: "100%" }}
            />
          </div>

          <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer", fontSize: 13 }}>
            <input
              type="checkbox"
              checked={config.lavaSecure}
              onChange={(e) => setConfig({ ...config, lavaSecure: e.target.checked })}
              style={{ width: 16, height: 16, accentColor: "var(--accent)" }}
            />
            <span>Gunakan SSL / TLS (Secure WSS)</span>
          </label>

          <div style={{ marginTop: 14 }}>
            <button
              type="submit"
              disabled={savingLavalink}
              style={{
                padding: "10px 20px",
                background: "var(--bg-secondary)",
                border: "1px solid var(--accent)",
                color: "var(--accent)",
                borderRadius: "var(--radius-sm)",
                fontWeight: 700,
                fontSize: 13,
                display: "flex",
                alignItems: "center",
                gap: 8,
                opacity: savingLavalink ? 0.6 : 1,
              }}
            >
              <Save size={16} /> {savingLavalink ? "Menyimpan…" : "Simpan Lavalink"}
            </button>
            <p style={{ color: "var(--fg-muted)", fontSize: 11.5, marginTop: 8 }}>
              Hanya tombol ini yang mengganti node. Perubahan nyata menghentikan lagu saat ini;
              menyimpan tanpa perubahan tidak mengganggu pemutaran.
            </p>
          </div>

          {/* Daftar node cadangan — dipakai untuk failover koneksi dan
              failover pencarian saat node utama lambat/macet. */}
          <div style={{ marginTop: 26, paddingTop: 18, borderTop: "1px solid var(--border)" }}>
            <h3 style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>Node Cadangan</h3>
            <p style={{ color: "var(--fg-muted)", fontSize: 11.5, marginBottom: 12 }}>
              Dicoba berurutan kalau node utama gagal tersambung, dan dipakai untuk pencarian
              kalau node utama membalas kosong. Semua bisa diubah kapan saja.
            </p>
            <div className="lava-node-head" aria-hidden="true">
              <span>Nama</span><span>Host</span><span>Port</span><span>Password</span>
              <span>Secure</span><span>Status</span><span>Aksi</span>
            </div>
            {lavaNodes.map((n, i) => {
              const nodeLabel = `${n.host}:${n.port || 443}`;
              const st = nodeStatus[nodeLabel];
              const isConn = !!st?.ok;
              return (
                <div key={i} className="lava-node-row">
                  <input
                    type="text"
                    value={n.name || ""}
                    onChange={(e) => handleNodeChange(i, { name: e.target.value })}
                    placeholder="nama"
                    aria-label={`Nama node cadangan ${i + 1}`}
                  />
                  <input
                    type="text"
                    className="lava-node-host"
                    value={n.host || ""}
                    onChange={(e) => handleNodeChange(i, { host: e.target.value })}
                    placeholder="host"
                    aria-label="Host"
                  />
                  <input
                    type="number"
                    className="lava-node-port"
                    value={n.port || 443}
                    onChange={(e) => handleNodeChange(i, { port: Number(e.target.value) })}
                    aria-label="Port"
                    title="Port"
                  />
                  <input
                    type="password"
                    className="lava-node-pass"
                    value={n.password || ""}
                    onChange={(e) => handleNodeChange(i, { password: e.target.value })}
                    placeholder={n.hasPassword ? "•••• (tersimpan)" : "password"}
                    aria-label="Password"
                  />
                  
                  <label className="lava-node-secure">
                    <input
                      type="checkbox"
                      checked={n.secure !== false}
                      onChange={(e) => handleNodeChange(i, { secure: e.target.checked })}
                      style={{ width: 15, height: 15, accentColor: "var(--accent)" }}
                    />
                    Secure
                  </label>
                  <span className="lava-node-connected" style={{ color: isConn ? "#2ecc71" : "var(--fg-muted)" }}>
                    <span className="lava-node-dot" style={{ background: isConn ? "#2ecc71" : "var(--fg-muted)" }} />
                    {isConn ? `Terhubung${st.ms ? ` · ${st.ms}ms` : ""}` : "Terputus"}
                  </span>
                  <button
                    type="button"
                    className="lava-node-del"
                    onClick={() => handleRemoveNode(i)}
                    title="Hapus node"
                    aria-label={`Hapus node cadangan ${i + 1}`}
                    style={{
                      display: "inline-flex", alignItems: "center", gap: 5,
                      color: "var(--error)", border: "1px solid rgba(255,59,48,0.35)",
                      borderRadius: "var(--radius-sm)", padding: "6px 10px", fontSize: 12,
                    }}
                  >
                    <Trash2 size={14} /> Hapus
                  </button>
                </div>
              );
            })}
            <div style={{ display: "flex", gap: 10, marginTop: 4 }}>
              <button
                type="button"
                onClick={handleAddNode}
                style={{ ...primaryBtn, background: "var(--bg-secondary)", color: "var(--accent)", border: "1px solid var(--accent)", padding: "8px 14px", fontSize: 12.5 }}
              >
                + Tambah Node
              </button>
              <button
                type="button"
                onClick={handleSaveNodes}
                disabled={savingNodes}
                style={{ ...primaryBtn, padding: "8px 14px", fontSize: 12.5, opacity: savingNodes ? 0.6 : 1 }}
              >
                <Save size={14} /> {savingNodes ? "Menyimpan…" : "Simpan Daftar Node"}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* ---------------- Token Bot ---------------- */}
      {tab === "token" && (
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
            <KeyRound size={18} color="var(--accent)" />
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>Token Bot Discord</h2>
          </div>
          <p style={{ color: "var(--fg-secondary)", fontSize: 12.5, lineHeight: 1.6, marginBottom: 14 }}>
            Token akun Discord (user token, bukan bot token) yang dipakai bot untuk login.
            Token disimpan di server dan tidak pernah dikirim balik ke browser.
          </p>

          <div style={{
            display: "flex", alignItems: "flex-start", gap: 10,
            padding: "10px 12px", marginBottom: 14,
            borderRadius: "var(--radius-sm)",
            border: `1px solid ${config.hasBotToken ? "rgba(0, 200, 83, 0.35)" : "rgba(255, 59, 48, 0.35)"}`,
            background: config.hasBotToken ? "rgba(0, 200, 83, 0.10)" : "rgba(255, 59, 48, 0.10)",
          }}>
            <span aria-hidden="true" style={{
              width: 8, height: 8, borderRadius: "50%", marginTop: 6, flexShrink: 0,
              background: config.hasBotToken ? "var(--success)" : "var(--error)",
            }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                {config.hasBotToken
                  ? `Token tersimpan${config.botTokenSource === "ui" ? " (dari dashboard)" : " (dari .env)"}`
                  : "Token Discord belum diisi"}
              </div>
              <div style={{ fontSize: 12, color: "var(--fg-secondary)", lineHeight: 1.5 }}>
                {tokenInfo.pendingRestart
                  ? "Bot sedang restart untuk memakai token baru — tunggu beberapa detik lalu muat ulang halaman ini."
                  : config.hasBotToken
                    ? "Ganti token di bawah hanya jika token lama sudah tidak valid."
                    : "Isi token agar bot bisa login ke Discord."}
              </div>
            </div>
          </div>

          <form onSubmit={handleSaveBotToken} style={{ display: "grid", gap: 10, maxWidth: 420 }}>
            <input
              type="password"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder="Tempel token Discord di sini"
              autoComplete="off"
              spellCheck={false}
              style={{ width: "100%" }}
            />
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <button
                type="submit"
                disabled={savingToken}
                style={{ ...primaryBtn, opacity: savingToken ? 0.6 : 1 }}
              >
                <Save size={16} /> {savingToken ? "Memeriksa…" : "Simpan Token"}
              </button>
              {config.botTokenSource === "ui" && (
                <button
                  type="button"
                  onClick={handleClearBotToken}
                  disabled={savingToken}
                  style={{
                    padding: "10px 18px",
                    background: "transparent",
                    border: "1px solid var(--border)",
                    color: "var(--fg-secondary)",
                    borderRadius: "var(--radius-sm)",
                    fontWeight: 600,
                    fontSize: 13,
                    opacity: savingToken ? 0.6 : 1,
                  }}
                >
                  Hapus Token Tersimpan
                </button>
              )}
            </div>
            <p style={{ color: "var(--fg-muted)", fontSize: 11.5 }}>
              Token diperiksa ke Discord dulu sebelum disimpan. Setelah valid, bot restart otomatis.
            </p>
          </form>

          {/* Fingerprint browser: Discord mengikat token ke browser asal token
              diambil. Preset dipilih sesuai browser, atau tempel User-Agent asli
              (navigator.userAgent di console browser itu). */}
          <form onSubmit={handleSaveFingerprint} style={{ marginTop: 20, paddingTop: 16, borderTop: "1px solid var(--border)" }}>
            <h3 style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>Fingerprint Browser (anti logout)</h3>
            <p style={{ color: "var(--fg-secondary)", fontSize: 12.5, lineHeight: 1.6, marginBottom: 12 }}>
              Discord memutus sesi kalau bot tidak terlihat seperti browser asal token. Pilih browser
              yang kamu pakai untuk menyalin token, atau tempel <code>navigator.userAgent</code> aslinya.
            </p>
            <div style={{ display: "grid", gap: 10, maxWidth: 520 }}>
              <div>
                <label style={{ display: "block", fontSize: 12.5, fontWeight: 600, marginBottom: 5 }}>Browser</label>
                <select
                  value={fingerprint.preset || "chrome"}
                  onChange={(e) => setFingerprint({ ...fingerprint, preset: e.target.value })}
                  style={{ width: "100%" }}
                >
                  {(config.fingerprintPresets || []).map((p) => (
                    <option key={p.key} value={p.key}>{p.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12.5, fontWeight: 600, marginBottom: 5 }}>
                  User-Agent (opsional — menimpa preset)
                </label>
                <input
                  type="text"
                  value={fingerprint.userAgent || ""}
                  onChange={(e) => setFingerprint({ ...fingerprint, userAgent: e.target.value })}
                  placeholder="Tempel navigator.userAgent dari browser asal token"
                  spellCheck={false}
                  style={{ width: "100%" }}
                />
              </div>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <button
                  type="submit"
                  disabled={savingFingerprint}
                  style={{ ...primaryBtn, opacity: savingFingerprint ? 0.6 : 1 }}
                >
                  <Save size={16} /> {savingFingerprint ? "Menyimpan…" : "Simpan Fingerprint"}
                </button>
              </div>
              <p style={{ color: "var(--fg-muted)", fontSize: 11.5 }}>
                Menyimpan fingerprint ikut me-restart bot, sama seperti ganti token.
              </p>
            </div>
          </form>
        </div>
      )}

      {/* ---------------- Fitur ---------------- */}
      {tab === "fitur" && (
        <form onSubmit={handleSaveFitur} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <h2 style={{ fontSize: 16, fontWeight: 700 }}>Fitur Tambahan</h2>
          <label style={{ display: "flex", alignItems: "flex-start", gap: 10, cursor: "pointer", fontSize: 13 }}>
            <input
              type="checkbox"
              checked={config.chatRequestsEnabled}
              onChange={(e) => setConfig({ ...config, chatRequestsEnabled: e.target.checked })}
              style={{ width: 16, height: 16, marginTop: 2, accentColor: "var(--accent)" }}
            />
            <div>
              <div style={{ fontWeight: 600 }}>Request Musik via Chat Discord</div>
              <div style={{ color: "var(--fg-secondary)", fontSize: 12 }}>
                Pengguna di server Discord dapat me-mention bot untuk memutar lagu (contoh: <code>@bot what if i call</code>). Default dinonaktifkan.
              </div>
            </div>
          </label>

          <label style={{ display: "flex", alignItems: "flex-start", gap: 10, cursor: "pointer", fontSize: 13 }}>
            <input
              type="checkbox"
              checked={config.loudnessLeveling}
              onChange={(e) => setConfig({ ...config, loudnessLeveling: e.target.checked })}
              style={{ width: 16, height: 16, marginTop: 2, accentColor: "var(--accent)" }}
            />
            <div>
              <div style={{ fontWeight: 600 }}>Samakan Keras Suara Antar Lagu</div>
              <div style={{ color: "var(--fg-secondary)", fontSize: 12 }}>
                Tiap lagu diukur sekali (LUFS) lalu volume disesuaikan otomatis, jadi lagu yang rekamannya pelan tidak tenggelam di volume 20%.
                Pengukuran jalan di belakang layar dan hasilnya disimpan.
              </div>
            </div>
          </label>

          <div>
            <button
              type="submit"
              disabled={savingFitur}
              style={{ ...primaryBtn, padding: "12px 28px", opacity: savingFitur ? 0.6 : 1 }}
            >
              <Save size={18} /> {savingFitur ? "Menyimpan…" : "Simpan Fitur"}
            </button>
            <p style={{ color: "var(--fg-muted)", fontSize: 11.5, marginTop: 8 }}>
              Tidak menyentuh Lavalink dan aman disimpan saat lagu sedang diputar.
            </p>
          </div>
        </form>
      )}

      {/* ---------------- Keamanan ---------------- */}
      {tab === "keamanan" && (
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
            <KeyRound size={18} color="var(--accent)" />
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>Keamanan Akun</h2>
          </div>
          <p style={{ color: "var(--fg-secondary)", fontSize: 12.5, lineHeight: 1.6, marginBottom: 16 }}>
            Ganti kata sandi dashboard. Sesi yang sedang aktif tetap berjalan sampai cookie-nya kedaluwarsa.
          </p>

          <form onSubmit={handleChangePassword} style={{ display: "grid", gap: 10, maxWidth: 360 }}>
            <input
              type="password"
              value={currentPw}
              onChange={(e) => setCurrentPw(e.target.value)}
              placeholder="Kata sandi saat ini"
              autoComplete="current-password"
              style={pwFieldStyle}
            />
            <input
              type="password"
              value={newPw}
              onChange={(e) => setNewPw(e.target.value)}
              placeholder="Kata sandi baru (min. 4 karakter)"
              autoComplete="new-password"
              style={pwFieldStyle}
            />
            <input
              type="password"
              value={confirmPw}
              onChange={(e) => setConfirmPw(e.target.value)}
              placeholder="Ulangi kata sandi baru"
              autoComplete="new-password"
              style={pwFieldStyle}
            />
            <div style={{ display: "flex", gap: 10, marginTop: 4, flexWrap: "wrap" }}>
              <button type="submit" disabled={pwBusy} style={{ ...primaryBtn, opacity: pwBusy ? 0.6 : 1 }}>
                <KeyRound size={16} /> {pwBusy ? "Menyimpan…" : "Ganti Password"}
              </button>
              <button
                type="button"
                onClick={handleLogout}
                style={{
                  padding: "10px 18px",
                  background: "transparent",
                  border: "1px solid var(--border)",
                  color: "var(--fg-secondary)",
                  borderRadius: "var(--radius-sm)",
                  fontWeight: 600,
                  fontSize: 13,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <LogOut size={16} /> Keluar
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
