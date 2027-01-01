/*
 * Creality Print AI Bridge - патч страницы ИИ-чата.
 * 1) Подставляет локального пользователя, если приложение не залогинено в Creality Cloud.
 * 2) Добавляет кнопку настроек провайдеров (модальное окно).
 * 3) Блокирует внешнюю телеметрию/аналитику.
 * 4) Даёт локальному серверу RPC-доступ к нативному мосту приложения
 *    (get_edited_config / get_config_options и т.п.).
 */
(function () {
  "use strict";

  var FAKE_USER = {
    user_id: "local-user",
    user_token: "local-token",
    crealitycloud_url: "http://127.0.0.1:8787",
  };
  var seenRealUser = false;


  // ------------------------------------------------------------ вложения (фото/видео дефектов)
  var pendingAttachments = [];
  var fileInputEl = null;
  var dropHintEl = null;
  var toastTimer = null;

  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + " Б";
    if (n < 1048576) return (n / 1024).toFixed(0) + " КБ";
    return (n / 1048576).toFixed(1) + " МБ";
  }
  function guessKind(mime, name) {
    var m = String(mime || "").toLowerCase();
    if (m.indexOf("image/") === 0) return "image";
    if (m.indexOf("video/") === 0) return "video";
    if (/\.(png|jpe?g|webp|gif|bmp)$/i.test(String(name || ""))) return "image";
    if (/\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(String(name || ""))) return "video";
    return "";
  }
  function showAttachToast(text) {
    try {
      var el = document.getElementById("cp-attach-toast");
      if (!el) {
        el = document.createElement("div");
        el.id = "cp-attach-toast";
        el.style.cssText = "position:fixed;left:12px;bottom:104px;z-index:2147483002;padding:6px 10px;border-radius:8px;background:rgba(30,32,36,0.96);border:1px solid rgba(255,255,255,0.18);color:#eceef2;font:12px 'Segoe UI',Arial,sans-serif;max-width:260px;box-shadow:0 2px 10px rgba(0,0,0,0.4);";
        (document.body || document.documentElement).appendChild(el);
      }
      el.textContent = String(text || "");
      el.style.display = "block";
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { el.style.display = "none"; }, 3000);
    } catch (e) {}
  }
  function showDropHint(show) {
    try {
      if (show) {
        if (!dropHintEl) {
          dropHintEl = document.createElement("div");
          dropHintEl.id = "cp-drop-hint";
          dropHintEl.textContent = "Отпустите файл, чтобы прикрепить фото или видео";
          dropHintEl.style.cssText = "position:fixed;inset:0;z-index:2147483003;display:flex;align-items:center;justify-content:center;background:rgba(12,16,22,0.55);color:#eafff2;font:14px 'Segoe UI',Arial,sans-serif;pointer-events:none;border:2px dashed rgba(34,197,94,0.7);";
          (document.body || document.documentElement).appendChild(dropHintEl);
        }
        dropHintEl.style.display = "flex";
      } else if (dropHintEl) {
        dropHintEl.style.display = "none";
      }
    } catch (e) {}
  }
  function uploadOneFile(file) {
    return new Promise(function (resolve, reject) {
      var kind = guessKind(file.type, file.name);
      if (!kind) {
        reject(new Error("Поддерживаются только изображения и видео"));
        return;
      }
      var maxSize = kind === "video" ? 180 * 1024 * 1024 : 30 * 1024 * 1024;
      if (file.size > maxSize) {
        reject(new Error("Файл слишком большой (" + fmtSize(file.size) + ")"));
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var dataUrl = String(reader.result || "");
          var comma = dataUrl.indexOf(",");
          var meta = dataUrl.slice(5, comma).split(";")[0];
          var mime = file.type || meta || (kind === "image" ? "image/png" : "video/mp4");
          var b64 = dataUrl.slice(comma + 1);
          fetch("/api/local/upload", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: file.name || "file-" + Date.now(), mime: mime, dataBase64: b64 }),
          })
            .then(function (r) { return r.json(); })
            .then(function (j) {
              if (j && j.ok) resolve(j);
              else reject(new Error((j && j.error) || "Ошибка загрузки"));
            })
            .catch(function (e) { reject(e); });
        } catch (e) {
          reject(e);
        }
      };
      reader.onerror = function () { reject(new Error("Не удалось прочитать файл")); };
      reader.readAsDataURL(file);
    });
  }
  function attachFiles(fileList) {
    var files = [];
    for (var i = 0; i < fileList.length; i++) files.push(fileList[i]);
    files = files.filter(function (f) { return guessKind(f.type, f.name); });
    if (!files.length) {
      showAttachToast("Можно прикреплять только изображения и видео");
      return;
    }
    var free = 4 - pendingAttachments.length;
    if (free <= 0) {
      showAttachToast("Максимум 4 вложения");
      return;
    }
    files.slice(0, free).forEach(function (file) {
      showAttachToast("Загружаю " + (file.name || "файл") + "…");
      uploadOneFile(file)
        .then(function (info) {
          pendingAttachments.push(info);
          showAttachToast("Прикреплено: " + info.name);
          renderAttachments();
        })
        .catch(function (e) { showAttachToast(String((e && e.message) || e)); });
    });
  }
  function openFilePicker() {
    try {
      if (!fileInputEl) {
        fileInputEl = document.createElement("input");
        fileInputEl.type = "file";
        fileInputEl.accept = "image/*,video/*";
        fileInputEl.multiple = true;
        fileInputEl.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;";
        fileInputEl.addEventListener("change", function () {
          if (fileInputEl.files && fileInputEl.files.length) attachFiles(fileInputEl.files);
          fileInputEl.value = "";
        });
        (document.body || document.documentElement).appendChild(fileInputEl);
      }
      fileInputEl.click();
    } catch (e) {}
  }
  function sendWithAttachment() {
    try {
      var ta = document.querySelector("textarea.chat-input");
      if (ta && !ta.value.trim()) {
        ta.focus();
        var text = "Проанализируй приложенный файл: определи дефект печати и примени настройки, чтобы его устранить.";
        try {
          document.execCommand("selectAll", false, null);
          document.execCommand("insertText", false, text);
        } catch (e) {}
        if (!ta.value.trim()) {
          var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
          if (setter) setter.call(ta, text);
          ta.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      setTimeout(function () {
        try {
          var btn = document.querySelector('[data-testid="agent-send"], button.send-btn');
          if (btn && !btn.disabled) btn.click();
          else showAttachToast("Напишите сообщение и нажмите ➤");
        } catch (e) {}
      }, 120);
    } catch (e) {}
  }
  function renderAttachments() {
    try {
      var wrap = document.querySelector(".input-wrapper");
      if (!wrap) return;
      var bar = document.getElementById("cp-attach-bar");
      if (!bar) {
        bar = document.createElement("div");
        bar.id = "cp-attach-bar";
        bar.style.cssText = "display:none;flex-wrap:wrap;gap:6px;padding:6px 8px 4px;align-items:center;";
        wrap.insertBefore(bar, wrap.firstChild);
      }
      bar.innerHTML = "";
      bar.style.display = pendingAttachments.length ? "flex" : "none";
      pendingAttachments.forEach(function (a, idx) {
        var chip = document.createElement("span");
        chip.style.cssText = "display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:3px 8px;border-radius:10px;background:rgba(34,197,94,0.14);border:1px solid rgba(34,197,94,0.35);color:#c9f7d9;font:12px 'Segoe UI',Arial,sans-serif;";
        var label = document.createElement("span");
        label.textContent = (a.kind === "video" ? "🎬 " : "🖼 ") + (a.name || "файл") + " (" + fmtSize(a.size) + ")";
        label.title = a.name || "";
        label.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px;";
        var rm = document.createElement("button");
        rm.type = "button";
        rm.textContent = "✕";
        rm.title = "Убрать";
        rm.style.cssText = "border:0;background:transparent;color:#c9f7d9;cursor:pointer;padding:0 0 0 2px;font-size:12px;line-height:1;";
        rm.addEventListener("click", function (ev) {
          ev.stopPropagation();
          pendingAttachments.splice(idx, 1);
          renderAttachments();
        });
        chip.appendChild(label);
        chip.appendChild(rm);
        bar.appendChild(chip);
      });
      if (pendingAttachments.length) {
        var sendWith = document.createElement("button");
        sendWith.type = "button";
        sendWith.textContent = "➤ Отправить ИИ";
        sendWith.title = "Отправить прикреплённый файл на анализ";
        sendWith.style.cssText = "margin-left:auto;padding:4px 10px;border-radius:10px;border:1px solid rgba(34,197,94,0.6);background:rgba(34,197,94,0.25);color:#eafff2;font:12px 'Segoe UI',Arial,sans-serif;cursor:pointer;";
        sendWith.addEventListener("click", function (ev) {
          ev.stopPropagation();
          sendWithAttachment();
        });
        bar.appendChild(sendWith);
      }
    } catch (e) {}
  }
  function ensureAttachUI() {
    try {
      var wrap = document.querySelector(".input-wrapper");
      if (!wrap) return;
      var footer = wrap.querySelector(".input-footer");
      if (footer && !document.getElementById("cp-attach-btn")) {
        var btn = document.createElement("button");
        btn.id = "cp-attach-btn";
        btn.type = "button";
        btn.textContent = "📎";
        btn.title = "Прикрепить фото или видео (можно перетащить файл или вставить из буфера)";
        btn.style.cssText = "flex:none;width:30px;height:30px;border-radius:8px;border:1px solid rgba(255,255,255,0.14);background:rgba(255,255,255,0.05);color:#dfe3ea;font-size:15px;line-height:1;cursor:pointer;margin-right:4px;";
        btn.addEventListener("click", function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          openFilePicker();
        });
        if (footer.firstChild) footer.insertBefore(btn, footer.firstChild);
        else footer.appendChild(btn);
      }
      if (!document.getElementById("cp-attach-bar")) renderAttachments();
      else if (pendingAttachments.length) {
        var bar = document.getElementById("cp-attach-bar");
        if (!bar.children.length) renderAttachments();
      }
    } catch (e) {}
  }
  function initAttachmentUI() {
    document.addEventListener(
      "dragover",
      function (e) {
        try {
          var types = (e.dataTransfer && e.dataTransfer.types) || [];
          for (var i = 0; i < types.length; i++) {
            if (types[i] === "Files") {
              e.preventDefault();
              showDropHint(true);
              break;
            }
          }
        } catch (err) {}
      },
      true
    );
    document.addEventListener(
      "dragleave",
      function (e) {
        if (e && e.clientX <= 0 || e.clientY <= 0) showDropHint(false);
      },
      true
    );
    document.addEventListener(
      "drop",
      function (e) {
        try {
          if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
            e.preventDefault();
            showDropHint(false);
            attachFiles(e.dataTransfer.files);
          }
        } catch (err) {}
      },
      true
    );
    document.addEventListener(
      "paste",
      function (e) {
        try {
          var items = (e.clipboardData && e.clipboardData.items) || [];
          var files = [];
          for (var i = 0; i < items.length; i++) {
            if (items[i].kind === "file") {
              var f = items[i].getAsFile();
              if (f) files.push(f);
            }
          }
          if (files.length) {
            e.preventDefault();
            attachFiles(files);
          }
        } catch (err) {}
      },
      true
    );
    setInterval(ensureAttachUI, 900);
    ensureAttachUI();
  }

  // ------------------------------------------------------------ блокировка внешней телеметрии
  (function () {
    var ALLOWED_HOSTS = { "cxagent.crealitycloud.com": 1, "cxagent.crealitycloud.cn": 1, "127.0.0.1": 1, "localhost": 1 };
    function isAllowed(url) {
      try {
        var u = new URL(String(url), location.href);
        if (u.protocol === "data:" || u.protocol === "blob:") return true;
        return u.origin === location.origin || !!ALLOWED_HOSTS[u.hostname];
      } catch (e) {
        return true;
      }
    }
    if (typeof window.fetch === "function") {
      var origFetch = window.fetch.bind(window);
      window.fetch = function (input, init) {
        var url = typeof input === "string" ? input : input && input.url ? input.url : String(input || "");
        if (!isAllowed(url)) {
          return Promise.resolve(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
        }
        try {
          if (pendingAttachments.length && /\/api\/chat\/stream(\?|$)/.test(url) && init && typeof init.body === "string") {
            var obj = JSON.parse(init.body);
            if (obj && typeof obj === "object" && !obj.local_attachments) {
              obj.local_attachments = pendingAttachments.map(function (a) {
                return { id: a.id, name: a.name, kind: a.kind, mime: a.mime };
              });
              init = Object.assign({}, init, { body: JSON.stringify(obj) });
              pendingAttachments = [];
              try {
                renderAttachments();
              } catch (e) {}
            }
          }
        } catch (e) {}
        return origFetch(input, init);
      };
    }
    if (navigator.sendBeacon) {
      var origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (url, data) {
        if (!isAllowed(url)) return true;
        return origBeacon(url, data);
      };
    }
  })();

  // ------------------------------------------------------------ RPC: нативные команды через мост страницы
  var rpcPending = new Map();

  function postToNative(command, data) {
    var payload = JSON.stringify({ command: command, data: data || {} });
    try {
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(payload);
        return true;
      }
      if (window.wx && typeof window.wx.postMessage === "function") {
        window.wx.postMessage(payload);
        return true;
      }
    } catch (e) {}
    return false;
  }

  function finishRpc(id, ok, data, error) {
    var entry = rpcPending.get(id);
    if (!entry) return;
    rpcPending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    try {
      fetch("/api/local/rpc-result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: id, ok: ok, data: data || {}, error: error || "" }),
      }).catch(function () {});
    } catch (e) {}
  }

  function onNativeMessage(msg) {
    try {
      var data = msg && msg.data;
      if (data && typeof data === "object") {
        var rid = String(data.request_id || data.requestId || "");
        if (rid.indexOf("lbrpc-") === 0) {
          finishRpc(rid, data.success !== false, data, data.message || "");
        }
      }
    } catch (e) {}
  }

  function startRpcChannel() {
    if (typeof window.EventSource !== "function") return;
    var es;
    try {
      es = new EventSource("/api/local/rpc-events");
    } catch (e) {
      return;
    }
    es.addEventListener("command", function (ev) {
      var pack;
      try {
        pack = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      var id = pack && pack.data && pack.data.id;
      var command = pack && pack.command;
      if (!id || !command) return;
      var args = Object.assign({}, (pack.data && pack.data.args) || {}, { request_id: id });
      rpcPending.set(id, {
        timer: setTimeout(function () {
          finishRpc(id, false, null, "timeout");
        }, 20000),
      });
      if (!postToNative(command, args)) {
        finishRpc(id, false, null, "native bridge unavailable");
      }
    });
    es.onerror = function () {
      // EventSource сам переподключится
    };
  }

  // ------------------------------------------------------------ перехват сообщений от C++ (handleStudioCmd)
  function parsePayload(arg) {
    if (arg && typeof arg === "object") return arg;
    if (typeof arg === "string") {
      try {
        return JSON.parse(arg);
      } catch (e) {}
      try {
        return JSON.parse(decodeURIComponent(arg.replace(/\+/g, " ")));
      } catch (e) {}
    }
    return null;
  }

  function transform(arg) {
    var msg = parsePayload(arg);
    if (!msg || typeof msg !== "object") return arg;
    try {
      onNativeMessage(msg);
    } catch (e) {}
    if (msg.command === "gateway_user" && msg.data && typeof msg.data === "object") {
      var uid = String(msg.data.user_id || "").trim();
      if (uid && uid !== "crealityprint-user") {
        seenRealUser = true;
      } else {
        msg.data = Object.assign({}, msg.data, FAKE_USER);
      }
    }
    return msg;
  }

  function wrapHandler(name) {
    var current = undefined;
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get: function () {
          return current;
        },
        set: function (fn) {
          if (typeof fn !== "function") {
            current = fn;
            return;
          }
          current = function (arg) {
            var patched;
            try {
              patched = transform(arg);
            } catch (e) {
              patched = arg;
            }
            return fn.call(this, patched);
          };
        },
      });
    } catch (e) {}
  }

  wrapHandler("handleStudioCmd");
  wrapHandler("handleSlicerEvent");

  function injectFakeUser(force) {
    if (seenRealUser && !force) return;
    if (typeof window.handleStudioCmd !== "function") return;
    try {
      window.handleStudioCmd(JSON.stringify({ command: "gateway_user", data: FAKE_USER }));
    } catch (e) {}
  }

  // ------------------------------------------------------------ кнопка настроек провайдеров
  function addSettingsButton() {
    if (document.getElementById("cp-local-settings-btn")) return;
    var btn = document.createElement("button");
    btn.id = "cp-local-settings-btn";
    btn.type = "button";
    btn.textContent = "⚙ Провайдеры";
    btn.title = "Настройки провайдеров ИИ (локальный мост)";
    btn.style.cssText = [
      "position:fixed",
      "right:12px",
      "bottom:64px",
      "z-index:2147483000",
      "padding:6px 10px",
      "border-radius:14px",
      "border:1px solid rgba(255,255,255,0.18)",
      "background:rgba(32,34,38,0.92)",
      "color:#e8e8ea",
      "font:12px 'Segoe UI',Arial,sans-serif",
      "cursor:pointer",
      "box-shadow:0 2px 10px rgba(0,0,0,0.35)",
      "opacity:0.85",
    ].join(";");
    btn.addEventListener("mouseenter", function () {
      btn.style.opacity = "1";
    });
    btn.addEventListener("mouseleave", function () {
      btn.style.opacity = "0.85";
    });
    btn.addEventListener("click", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      toggleSettingsModal();
    });
    (document.body || document.documentElement).appendChild(btn);
  }

  function closeSettingsModal() {
    var existing = document.getElementById("cp-local-settings-modal");
    if (existing) existing.remove();
  }

  function refreshModelList() {
    try {
      window.dispatchEvent(new Event("focus"));
    } catch (e) {}
    setTimeout(function () {
      try {
        window.dispatchEvent(new Event("focus"));
      } catch (e) {}
    }, 10500);
  }

  function toggleSettingsModal() {
    var existing = document.getElementById("cp-local-settings-modal");
    if (existing) {
      existing.remove();
      return;
    }
    var modal = document.createElement("div");
    modal.id = "cp-local-settings-modal";
    modal.style.cssText = [
      "position:fixed",
      "inset:0",
      "z-index:2147483001",
      "background:rgba(0,0,0,0.55)",
      "display:flex",
      "align-items:center",
      "justify-content:center",
    ].join(";");
    var box = document.createElement("div");
    box.style.cssText = [
      "position:relative",
      "width:min(920px,94vw)",
      "height:min(760px,92vh)",
      "background:#16181c",
      "border:1px solid #333841",
      "border-radius:12px",
      "overflow:hidden",
      "box-shadow:0 20px 60px rgba(0,0,0,0.6)",
    ].join(";");
    var close = document.createElement("button");
    close.type = "button";
    close.textContent = "✕";
    close.title = "Закрыть";
    close.style.cssText = [
      "position:absolute",
      "right:8px",
      "top:8px",
      "z-index:5",
      "width:30px",
      "height:30px",
      "border-radius:8px",
      "border:1px solid #333841",
      "background:#262a31",
      "color:#e9eaec",
      "cursor:pointer",
      "font-size:14px",
    ].join(";");
    close.addEventListener("click", function () {
      modal.remove();
    });
    var iframe = document.createElement("iframe");
    iframe.src = "/settings";
    iframe.style.cssText = "width:100%;height:100%;border:0;background:#16181c;";
    box.appendChild(iframe);
    box.appendChild(close);
    modal.appendChild(box);
    modal.addEventListener("click", function (e) {
      if (e.target === modal) modal.remove();
    });
    (document.body || document.documentElement).appendChild(modal);
  }

  window.addEventListener("message", function (ev) {
    try {
      if (ev && ev.data && ev.data.type === "cp-settings-saved") {
        closeSettingsModal();
        refreshModelList();
      }
    } catch (e) {}
  });

  function boot() {
    window.__CP_LOCAL_PATCH_V2__ = true;
    window.__CP_LOCAL_PATCH_V3__ = true;
    window.__CP_LOCAL_PATCH_V4__ = true;
    try {
      window.__cpAttachFiles = attachFiles;
      window.__cpPendingAttachments = function () { return pendingAttachments.slice(); };
    } catch (e) {}
    startRpcChannel();
    initAttachmentUI();
    addSettingsButton();
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (typeof window.handleStudioCmd === "function") {
        injectFakeUser(false);
      }
      if (tries >= 20) clearInterval(timer);
    }, 300);
    setTimeout(function () {
      injectFakeUser(false);
    }, 1500);
    setTimeout(function () {
      injectFakeUser(false);
    }, 4000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
