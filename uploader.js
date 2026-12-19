import { splitEpubFile } from "./epub-splitter.js";
import { readZip } from "./zip-utils.js";


const $ = id => document.getElementById(id);

let directoryHandle = null;
let scannedFiles = [];
let busy = false;

const DB_NAME = "rulate-md-uploader";
const STORE = "data";

let dbPromise = null;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);

      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE);
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      request.onerror = () => { dbPromise = null; reject(request.error); };
    });
  }

  return dbPromise;
}

async function dbGet(key) {
  const db = await openDB();

  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE, "readonly")
      .objectStore(STORE).get(key);

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function dbSet(key, value) {
  const db = await openDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, key);

    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// --------------------------------------------------
// НАСТРОЙКИ
// --------------------------------------------------

async function restoreSettings() {
  const settings = await chrome.storage.local.get([
    "delayed",
    "subscription",
    "price"
  ]);

  if (settings.delayed !== undefined) {
    $("delayed").checked = settings.delayed;
  }

  if (settings.subscription !== undefined) {
    $("subscription").checked = settings.subscription;
  }

  if (settings.price !== undefined) {
    $("price").value = settings.price;
  }
}

async function saveSettings() {
  await chrome.storage.local.set({
    delayed: $("delayed").checked,
    subscription: $("subscription").checked,
    price: $("price").value
  });
}

const TOOL_SETTING_IDS = [
  "paymentMode", "paidFrom", "chunkSize", "volumeRules",
  "standaloneSplitThreshold", "standaloneSplitTarget", "standaloneSplitMinimum"
];

async function restoreToolSettings() {
  const { toolSettings } = await chrome.storage.local.get(["toolSettings"]);
  if (toolSettings) {
    for (const id of TOOL_SETTING_IDS) {
      if (toolSettings[id] !== undefined) $(id).value = toolSettings[id];
    }
  }
  $("paidFrom").disabled = $("paymentMode").value !== "paid_from";
}

async function saveToolSettings() {
  const values = {};
  for (const id of TOOL_SETTING_IDS) values[id] = $(id).value;
  await chrome.storage.local.set({ toolSettings: values });
}

TOOL_SETTING_IDS.forEach(id => $(id).addEventListener("change", saveToolSettings));

["delayed", "subscription", "price"].forEach(id => {
  $(id).addEventListener("change", saveSettings);
});

// --------------------------------------------------
// ИСТОРИЯ
// --------------------------------------------------

async function getHistory() {
  return (await dbGet("history")) || [];
}

async function addHistory(record) {
  const history = await getHistory();

  history.unshift(record);

  await dbSet("history", history.slice(0, 500));

  await renderHistory();
}

async function renderHistory() {
  const history = await getHistory();
  const container = $("historyList");

  container.replaceChildren();

  if (!history.length) {
    container.textContent = "История пока пуста.";
    return;
  }

  for (const item of history) {
    const row = document.createElement("div");
    row.className = "history-item";

    const title = document.createElement("strong");
    title.textContent =
      `Книга ${item.bookId} — ${item.files.length} файлов`;

    const date = document.createElement("small");
    date.textContent =
      new Date(item.date).toLocaleString("ru-RU");

    const result = document.createElement("div");
    result.textContent =
      item.result === "error"
        ? `Ошибка: ${item.details}`
        : "Форма отправлена, результат RuLate не подтверждён.";

    const names = document.createElement("div");
    names.textContent = item.files.join(", ");

    row.append(title, date, result, names);
    container.append(row);
  }
}

$("clearHistory").addEventListener("click", async () => {
  if (!confirm("Очистить историю операций?")) return;

  await dbSet("history", []);
  await renderHistory();
});

// --------------------------------------------------
// СОСТОЯНИЕ ФАЙЛОВ
// --------------------------------------------------

async function getFileStates() {
  return (await dbGet("fileStates")) || {};
}

// Старый ключ (путь + размер + дата изменения) оставлен только для чтения прежних записей.
function legacyFileKey(item) {
  return [
    item.relativePath,
    item.file.size,
    item.file.lastModified
  ].join("|");
}

// Новый ключ: ID книги + размер + хэш содержимого. Пересозданный файл с тем же текстом
// не будет отправлен повторно, а изменённый — будет считаться новым.
async function fileKey(item) {
  if (item._contentKey) return item._contentKey;

  const digest = await crypto.subtle.digest(
    "SHA-256",
    await item.file.arrayBuffer()
  );

  const hex = [...new Uint8Array(digest)].slice(0, 16)
    .map(byte => byte.toString(16).padStart(2, "0")).join("");

  item._contentKey = `v2|${item.bookId || ""}|${item.file.size}|${hex}`;

  return item._contentKey;
}

async function findSavedState(states, item) {
  return states[await fileKey(item)] || states[legacyFileKey(item)] || null;
}

async function forgetFileState(states, item) {
  delete states[await fileKey(item)];
  delete states[legacyFileKey(item)];
}

async function saveFileState(item, state, details = "") {
  const states = await getFileStates();

  states[await fileKey(item)] = {
    state,
    details,
    fileName: item.relativePath,
    bookId: item.bookId,
    updated: new Date().toISOString()
  };

  await dbSet("fileStates", states);

  item.state = state;
  item.details = details;

  renderGroups();
}

function getStateLabel(state) {
  switch (state) {
    case "submitted":
      return ["Отправлено, не проверено", "submitted"];

    case "verified":
      return ["Подтверждено", "verified"];

    case "error":
      return ["Ошибка", "error"];

    default:
      return ["Не проверено", ""];
  }
}

// --------------------------------------------------
// ID И СОРТИРОВКА
// --------------------------------------------------

function extractBookId(name) {
  const match = name.match(/(?:^|[^\d])(\d{6})(?!\d)/);
  return match ? match[1] : "";
}

function getPartNumber(name) {
  const match = name.match(/part(\d+)\.md$/i);

  return match ? Number(match[1]) : null;
}

function sortFiles(a, b) {
  const pa = getPartNumber(a.file.name);
  const pb = getPartNumber(b.file.name);

  if (pa !== null && pb !== null) return pa - pb;
  if (pa !== null) return -1;
  if (pb !== null) return 1;

  return a.relativePath.localeCompare(
    b.relativePath,
    "ru",
    { numeric: true }
  );
}

// --------------------------------------------------
// ВЫБОР И СОХРАНЕНИЕ ПАПКИ
// --------------------------------------------------

$("chooseFolder").addEventListener("click", async () => {
  try {
    const handle = await window.showDirectoryPicker({
      mode: "read"
    });

    directoryHandle = handle;

    await dbSet("directoryHandle", handle);

    $("folderName").textContent =
      `Выбрана папка: ${handle.name}`;

    $("scanFolder").disabled = false;

    scannedFiles = [];

    renderGroups();

    $("scanStatus").textContent =
      "Папка сохранена. Сканирование не запускалось.";

    $("log").textContent = "";

  } catch (error) {
    if (error.name !== "AbortError") {
      $("log").textContent = error.message;
    }
  }
});

async function restoreFolder() {
  directoryHandle = await dbGet("directoryHandle");

  if (directoryHandle) {
    $("folderName").textContent =
      `Сохранённая папка: ${directoryHandle.name}`;

    $("scanFolder").disabled = false;
  }
}

// --------------------------------------------------
// СКАНИРОВАНИЕ
// --------------------------------------------------

async function scanDirectory(handle, prefix = "") {
  const result = [];

  for await (const [name, child] of handle.entries()) {
    const path = prefix ? `${prefix}/${name}` : name;

    if (child.kind === "directory") {
      result.push(
        ...await scanDirectory(child, path)
      );

      continue;
    }

    if (!name.toLowerCase().endsWith(".md")) {
      continue;
    }

    const file = await child.getFile();

    result.push({
      file,
      relativePath: path,
      bookId: extractBookId(name),
      selected: Boolean(extractBookId(name)),
      state: "unknown",
      details: ""
    });
  }

  return result;
}

async function scanFolder() {
  if (!directoryHandle || busy) return;

  $("scanFolder").disabled = true;
  $("scanStatus").textContent = "Сканирование...";

  try {
    scannedFiles = await scanDirectory(directoryHandle);

    const states = await getFileStates();

    for (const item of scannedFiles) {
      const saved = await findSavedState(states, item);

      if (saved) {
        item.state = saved.state;
        item.details = saved.details || "";
      }
    }

    scannedFiles.sort((a, b) => {
      const idCompare =
        (a.bookId || "~~~~").localeCompare(b.bookId || "~~~~");

      return idCompare || sortFiles(a, b);
    });

    $("scanStatus").textContent =
      `Найдено MD-файлов: ${scannedFiles.length}`;

    $("log").textContent = "Сканирование завершено.";

    renderGroups();

  } catch (error) {
    $("scanStatus").textContent =
      `Ошибка: ${error.message}`;

  } finally {
    $("scanFolder").disabled = false;
  }
}

$("scanFolder").addEventListener("click", async () => {
  try {
    const permission =
      await directoryHandle.queryPermission({ mode: "read" });

    if (permission !== "granted") {
      const granted =
        await directoryHandle.requestPermission({ mode: "read" });

      if (granted !== "granted") {
        $("log").textContent =
          "Нет разрешения на чтение папки.";

        return;
      }
    }

    await scanFolder();

  } catch (error) {
    $("log").textContent = error.message;
  }
});

// --------------------------------------------------
// ГРУППИРОВКА
// --------------------------------------------------

function getGroups() {
  const groups = new Map();

  scannedFiles.forEach((item, index) => {
    const key = item.bookId || `unknown-${index}`;

    if (!groups.has(key)) {
      groups.set(key, []);
    }

    groups.get(key).push(item);
  });

  return groups;
}

function getSelectedFiles() {
  return scannedFiles.filter(item => item.selected);
}

function updateSelection() {
  const count = getSelectedFiles().length;

  $("selectionInfo").textContent =
    `Выбрано MD-файлов: ${count}`;

  $("uploadButton").disabled = busy || count === 0;
}

function renderGroups() {
  const container = $("groups");

  container.replaceChildren();

  if (!scannedFiles.length) {
    container.textContent =
      "MD-файлы не найдены.";

    updateSelection();
    return;
  }

  for (const [id, items] of getGroups()) {
    const group = document.createElement("div");
    group.className = "group";

    const header = document.createElement("div");
    header.className = "group-header";

    const groupCheck = document.createElement("input");
    groupCheck.type = "checkbox";
    groupCheck.checked = items.every(item => item.selected);

    groupCheck.indeterminate =
      items.some(item => item.selected) && !groupCheck.checked;

    groupCheck.addEventListener("change", () => {
      items.forEach(item => {
        item.selected = groupCheck.checked;
      });

      renderGroups();
    });

    const title = document.createElement("strong");

    title.textContent = id.startsWith("unknown-")
      ? "ID не найден"
      : `Книга ${id}`;

    const count = document.createElement("span");
    count.textContent = `${items.length} файлов`;

    header.append(groupCheck, title, count);

    const list = document.createElement("div");
    list.className = "group-files";

    for (const item of items) {
      const row = document.createElement("div");
      row.className = "file-row";

      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = item.selected;
      check.disabled = !item.bookId;

      check.addEventListener("change", () => {
        item.selected = check.checked;
        renderGroups();
      });

      const name = document.createElement("span");
      name.className = "file-name";
      name.textContent = item.relativePath;

      const status = document.createElement("span");
      const [label, cssClass] = getStateLabel(item.state);

      status.className = `file-status ${cssClass}`;
      status.textContent = label;

      row.append(check, name, status);
      list.append(row);
    }

    group.append(header, list);
    container.append(group);
  }

  updateSelection();
}

// --------------------------------------------------
// ОЖИДАНИЕ ЗАГРУЗКИ СТРАНИЦЫ
// --------------------------------------------------

async function waitForTab(tabId, targetUrl) {
  const current = await chrome.tabs.get(tabId);

  if (
    current.status === "complete" &&
    current.url?.startsWith(targetUrl)
  ) {
    return;
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);

      reject(new Error(
        "Страница книги не открылась за 30 секунд. Возможно, нужно войти в аккаунт RuLate."
      ));
    }, 30000);

    function listener(updatedId, changeInfo, tab) {
      if (
        updatedId === tabId &&
        changeInfo.status === "complete" &&
        tab.url?.startsWith(targetUrl)
      ) {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
  });
}

// --------------------------------------------------
// ОТПРАВКА В RULATE
// --------------------------------------------------

// Вкладки расширения по «слотам» (чужие открытые вкладки RuLate не трогаем):
//   "login"  — страница входа;
//   "check"  — фоновая проверка входа (закрывается сама);
//   остальные — по одной вкладке на каждую книгу: после загрузки они остаются открытыми,
//   чтобы можно было проверить результат.
const tabSlots = new Map();

function navigateAndWait(tabId, startNavigation, targetUrl, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let sawLoading = false;

    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(
        "Страница книги не открылась за 30 секунд. Возможно, нужно войти в аккаунт RuLate."
      ));
    }, timeoutMs);

    function listener(updatedId, changeInfo, tab) {
      if (updatedId !== tabId) return;
      if (changeInfo.status === "loading") sawLoading = true;

      if (
        changeInfo.status === "complete" &&
        sawLoading &&
        tab.url?.startsWith(targetUrl)
      ) {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);

    Promise.resolve(startNavigation()).catch(error => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      reject(error);
    });
  });
}

async function openBookTab(bookUrl, active = true, slot = "work") {
  const knownId = tabSlots.get(slot);

  if (knownId !== undefined) {
    let tab = null;

    try {
      tab = await chrome.tabs.get(knownId);
    } catch (_) {
      tabSlots.delete(slot);
    }

    if (tab) {
      await navigateAndWait(
        tab.id,
        () => tab.url === bookUrl
          ? chrome.tabs.reload(tab.id)
          : chrome.tabs.update(tab.id, { url: bookUrl, active }),
        bookUrl
      );

      return tab.id;
    }
  }

  const tab = await chrome.tabs.create({ url: bookUrl, active });
  tabSlots.set(slot, tab.id);
  await waitForTab(tab.id, bookUrl);

  return tab.id;
}

async function closeTabSlot(slot) {
  const id = tabSlots.get(slot);
  tabSlots.delete(slot);

  if (id !== undefined) {
    try { await chrome.tabs.remove(id); } catch (_) { /* вкладку уже закрыли */ }
  }
}

// После requestSubmit страница уходит на перезагрузку. Не переходим к следующему шагу,
// пока она не ответила: иначе новая навигация может оборвать отправку.
function armSubmitWatcher(tabId) {
  const state = { started: false, done: false, finalUrl: "" };
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });

  function listener(updatedId, changeInfo, tab) {
    if (updatedId !== tabId) return;
    if (changeInfo.status === "loading") state.started = true;

    if (changeInfo.status === "complete" && state.started) {
      state.done = true;
      state.finalUrl = tab.url || "";
      resolveDone();
    }
  }

  chrome.tabs.onUpdated.addListener(listener);

  return {
    state,
    done,
    disarm: () => chrome.tabs.onUpdated.removeListener(listener)
  };
}

async function waitForSubmitResult(watcher) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const begun = Date.now();

  while (!watcher.state.started && Date.now() - begun < 15000) {
    await sleep(250);
  }

  if (!watcher.state.started) return { started: false, navigated: false };

  await Promise.race([watcher.done, sleep(120000)]);

  return {
    started: true,
    navigated: watcher.state.done,
    url: watcher.state.finalUrl
  };
}

// Best-effort: ищет сводку ошибок валидации формы. Если разметка RuLate другая — вернёт пустую строку.
async function readPageProblems(tabId) {
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        // Только сводка ошибок валидации формы. Общие .alert-* не используем: на RuLate так оформлены
// посторонние баннеры (например, про подтверждение email для комментариев) — это ложные срабатывания.
        const selector = ".errorSummary";

        return [...document.querySelectorAll(selector)]
          .map(element => (element.innerText || "").trim())
          .filter(Boolean)
          .slice(0, 3)
          .join(" | ")
          .slice(0, 300);
      }
    });

    return result?.[0]?.result || "";
  } catch (_) {
    return "";
  }
}

// slot — вкладка этой книги в текущем запуске: все пачки одной книги идут в неё, и она остаётся открытой.
async function uploadToRulate(bookId, items, slot = "upload") {
  const bookUrl =
    `https://tl.rulate.ru/book/${bookId}`;

  const tabId = await openBookTab(bookUrl, true, slot);

  const payload = await Promise.all(
    items.map(async item => ({
      name: item.file.name,
      text: await item.file.text()
    }))
  );

  const watcher = armSubmitWatcher(tabId);
  let injected = null;

  try {
    injected = await chrome.scripting.executeScript({
      target: { tabId },

      args: [{
        files: payload,
        delayed: $("delayed").checked,
        subscription: $("subscription").checked,
        price: $("subscription").checked ? $("price").value : ""
      }],

    func: async config => {
      const wait = ms =>
        new Promise(resolve => setTimeout(resolve, ms));

      const textOf = element =>
        (element.innerText || element.textContent || "")
          .trim().toLowerCase();

      const addLink =
        [...document.querySelectorAll("a")]
          .find(a => textOf(a) === "добавить главы");

      if (!addLink) {
        throw new Error(
          'Не найдена ссылка «Добавить главы».'
        );
      }

      addLink.click();
      await wait(300);

      const fromFile =
        [...document.querySelectorAll("a")]
          .find(a =>
            textOf(a) === "загрузить главы из файла"
          );

      if (!fromFile) {
        throw new Error(
          "Не найден пункт загрузки из файла."
        );
      }

      fromFile.click();

      let input;

      for (let i = 0; i < 40; i++) {
        input = document.querySelector(
          'input[type="file"][name="files[]"]'
        );

        if (input) break;

        await wait(200);
      }

      if (!input) {
        throw new Error(
          "Не появилось поле выбора файлов."
        );
      }

      const form = input.closest("form");

      if (!form) {
        throw new Error("Не найдена форма загрузки.");
      }

      const statusSelect =
        form.querySelector("#Chapter_status");

      const delayedCheckbox =
        form.querySelector("#post_open_");

      const subscriptionCheckbox =
        form.querySelector("#subscription_chaps");

      const priceInput =
        form.querySelector("#Chapter_subscription_price");

      if (
        !statusSelect ||
        !delayedCheckbox ||
        !subscriptionCheckbox ||
        !priceInput
      ) {
        throw new Error(
          "Не найдены настройки формы RuLate."
        );
      }

      statusSelect.value = "3";

      statusSelect.dispatchEvent(
        new Event("change", { bubbles: true })
      );

      delayedCheckbox.checked =
        Boolean(config.delayed);

      delayedCheckbox.dispatchEvent(
        new Event("change", { bubbles: true })
      );

      subscriptionCheckbox.checked =
        Boolean(config.subscription);

      subscriptionCheckbox.dispatchEvent(
        new Event("change", { bubbles: true })
      );

      if (config.subscription) {
        priceInput.value = config.price;

        priceInput.dispatchEvent(
          new Event("input", { bubbles: true })
        );

        priceInput.dispatchEvent(
          new Event("change", { bubbles: true })
        );
      }

      const transfer = new DataTransfer();

      for (const item of config.files) {
        transfer.items.add(
          new File([item.text], item.name, {
            type: "text/markdown;charset=utf-8"
          })
        );
      }

      input.files = transfer.files;

      input.dispatchEvent(
        new Event("input", { bubbles: true })
      );

      input.dispatchEvent(
        new Event("change", { bubbles: true })
      );

      const submit =
        form.querySelector(
          'button[type="submit"][name="yt0"]'
        ) ||
        [...form.querySelectorAll(
          'button[type="submit"]'
        )].find(button => textOf(button) === "загрузить");

      if (!submit) {
        throw new Error(
          "Не найдена кнопка загрузки."
        );
      }

      form.requestSubmit(submit);

      return "Форма RuLate отправлена.";
    }
    });
  } catch (error) {
    // Страница могла уйти на перезагрузку сразу после отправки и оборвать скрипт.
    if (!watcher.state.started) {
      watcher.disarm();
      throw error;
    }
  }

  let outcome;

  try {
    outcome = await waitForSubmitResult(watcher);
  } finally {
    watcher.disarm();
  }

  let note;

  if (!outcome.started) {
    note = "Переход после отправки не обнаружен (форма могла уйти без перезагрузки страницы).";
  } else if (!outcome.navigated) {
    note = "Страница не завершила загрузку за 2 минуты после отправки.";
  } else {
    const problems = await readPageProblems(tabId);

    if (problems) {
      throw new Error(`RuLate вернул сообщение об ошибке: ${problems}`);
    }

    note = `Страница ответила (${outcome.url}).`;
  }

  const base = injected?.[0]?.result || "Форма RuLate отправлена.";

  return `${base} ${note}`;
}

// --------------------------------------------------
// ЗАПУСК ЗАГРУЗКИ
// --------------------------------------------------

let uploadStarting = false;

// Флаг ставится сразу при клике (до проверки входа), чтобы повторный клик не отправил файлы дважды.
async function uploadSelected() {
  if (busy || uploadStarting) return;
  uploadStarting = true;
  $("uploadButton").disabled = true;
  try {
    await uploadSelectedRun();
  } finally {
    uploadStarting = false;
    updateSelection();
  }
}

async function uploadSelectedRun() {

  const chosen = getSelectedFiles();

  if (!chosen.length) return;

  const ids = [
    ...new Set(chosen.map(item => item.bookId))
  ];

  if (ids.some(id => !id)) {
    $("log").textContent =
      "Есть файлы без шестизначного ID.";

    return;
  }

  if (ids.length !== 1) {
    $("log").textContent =
      "За одну операцию выбирай файлы только одной книги.";

    return;
  }

  if (chosen.length > 20) {
    $("log").textContent =
      "Максимум 20 MD-файлов за одну отправку.";

    return;
  }

  if (
    $("subscription").checked &&
    (
      !/^\d+(\.\d+)?$/.test($("price").value) ||
      Number($("price").value) < 0
    )
  ) {
    $("log").textContent =
      "Укажи корректную стоимость подписки.";

    return;
  }

  const already = chosen.filter(item =>
    ["submitted", "verified"].includes(item.state)
  );

  if (
    already.length &&
    !confirm(
      `${already.length} из выбранных файлов уже отмечены как отправленные. ` +
      "Повторная отправка может создать дубли глав на RuLate. Отправить всё равно?"
    )
  ) {
    return;
  }

  $("operationStatus").textContent = "Проверяю вход в RuLate…";
  if (!(await ensureLoggedIn())) { $("operationStatus").textContent = "Загрузка отменена"; return; }

  const bookId = ids[0];

  busy = true;
  updateSelection();

  $("chooseFolder").disabled = true;
  $("scanFolder").disabled = true;
  $("operationStatus").textContent = "Выполняется загрузка...";

  const date = new Date().toISOString();
  const names = chosen.map(item => item.relativePath);

  try {
    $("log").textContent =
      `Подготовка ${chosen.length} файлов книги ${bookId}...`;

    const result =
      await uploadToRulate(bookId, chosen, `manual-${Date.now()}`);

    for (const item of chosen) {
      await saveFileState(
        item,
        "submitted",
        "Форма отправлена. Результат сервера не подтверждён."
      );
    }

    $("log").textContent =
      `${result}\n\n` +
      "ВНИМАНИЕ: отправка формы ещё не подтверждает успешную загрузку.";

    $("operationStatus").textContent =
      "Форма отправлена";

    await addHistory({
      date,
      bookId,
      files: names,
      result: "submitted",
      details: "Результат сервера не подтверждён."
    });

  } catch (error) {
    for (const item of chosen) {
      await saveFileState(
        item,
        "error",
        error.message
      );
    }

    $("log").textContent =
      `Ошибка: ${error.message}`;

    $("operationStatus").textContent =
      "Ошибка";

    await addHistory({
      date,
      bookId,
      files: names,
      result: "error",
      details: error.message
    });

  } finally {
    busy = false;

    $("chooseFolder").disabled = false;
    $("scanFolder").disabled = !directoryHandle;

    updateSelection();
  }
}

$("uploadButton").addEventListener(
  "click",
  uploadSelected
);

$("resetStates").addEventListener("click", async () => {
  const chosen = getSelectedFiles();

  if (!chosen.length) return;

  if (!confirm(
    `Сбросить статус отправки у ${chosen.length} выбранных файлов? ` +
    "Они снова станут доступны для загрузки; если главы уже есть на RuLate, возможны дубли."
  )) return;

  const states = await getFileStates();

  for (const item of chosen) {
    await forgetFileState(states, item);
    item.state = "unknown";
    item.details = "";
  }

  await dbSet("fileStates", states);
  renderGroups();
});

// --------------------------------------------------
// ВХОД В RULATE
// Расширение не хранит пароль и не входит само: оно работает с тем входом,
// который уже выполнен в этом браузере. Здесь — кнопка перехода к входу и проверка.
// --------------------------------------------------

const RULATE_HOME = "https://tl.rulate.ru/";
let awaitingLogin = false;
let loginBusy = false;

// Выполняется внутри страницы RuLate. Признаки общие для сайтов, а не привязаны к конкретной разметке.
function detectLoginState() {
  const text = element => (element.textContent || "").replace(/\s+/g, " ").trim();
  const links = [...document.querySelectorAll("a[href]")];
  const hasLogout = links.some(link =>
    /logout|signout|sign-out/i.test(link.getAttribute("href")) ||
    /^(выйти|выход|выйти из аккаунта)$/i.test(text(link)));
  if (hasLogout) return "in";
  const hasPassword = Boolean(document.querySelector('input[type="password"]'));
  const hasLoginLink = links.some(link =>
    /login|signin|sign-in|\/auth\b/i.test(link.getAttribute("href")) ||
    /^(войти|вход|авторизация|войти в аккаунт)$/i.test(text(link)));
  return hasPassword || hasLoginLink ? "out" : "unknown";
}

// Ссылка на вход на самой странице RuLate (только в пределах того же сайта).
function findLoginHref() {
  const text = element => (element.textContent || "").replace(/\s+/g, " ").trim();
  const link = [...document.querySelectorAll("a[href]")].find(item =>
    /login|signin|sign-in|\/auth\b/i.test(item.getAttribute("href")) ||
    /^(войти|вход|авторизация|войти в аккаунт)$/i.test(text(item)));
  if (!link) return "";
  try {
    const url = new URL(link.getAttribute("href"), location.href);
    return url.origin === location.origin ? url.href : "";
  } catch (_) {
    return "";
  }
}

const LOGIN_VIEW = {
  idle: ["neutral", "RuLate: вход не проверен"],
  checking: ["info", "RuLate: проверяю вход…"],
  in: ["success", "RuLate: вход выполнен"],
  out: ["danger", "RuLate: вход не выполнен"],
  unknown: ["warn", "RuLate: не удалось определить вход"],
  waiting: ["warn", "RuLate: войди на открывшейся вкладке"]
};

function setLoginStatus(state, hint = "") {
  const [cls, label] = LOGIN_VIEW[state] || LOGIN_VIEW.idle;
  const chip = $("loginStatus");
  chip.className = `chip chip-${cls}`;
  chip.textContent = label;
  chip.title = hint;
}

async function checkRulateLogin() {
  if (loginBusy) return "unknown";
  loginBusy = true;
  setLoginStatus("checking");
  try {
    const tabId = await openBookTab(RULATE_HOME, false, "check");
    const result = await chrome.scripting.executeScript({ target: { tabId }, func: detectLoginState });
    const value = result?.[0]?.result;
    const state = value === "in" || value === "out" ? value : "unknown";
    setLoginStatus(state);
    return state;
  } catch (error) {
    setLoginStatus("unknown", error.message);
    return "unknown";
  } finally {
    loginBusy = false;
    await closeTabSlot("check");
  }
}

// Перед загрузкой: если похоже, что пользователь не вошёл, предупреждаем, но решение оставляем ему.
async function ensureLoggedIn() {
  const state = await checkRulateLogin();
  if (state !== "out") return true;
  return confirm(
    "Похоже, ты не вошла в аккаунт RuLate: загрузка, скорее всего, не сработает.\n\n" +
    "Нажми «Отмена», затем «Войти на RuLate» в шапке и повтори запуск.\n" +
    "Если ты уверена, что вход выполнен, нажми «ОК», чтобы продолжить."
  );
}

async function rulateLogin() {
  if (loginBusy) return;
  loginBusy = true;
  setLoginStatus("checking");
  try {
    const tabId = await openBookTab(RULATE_HOME, true, "login");
    const state = (await chrome.scripting.executeScript({ target: { tabId }, func: detectLoginState }))?.[0]?.result;
    if (state === "in") {
      setLoginStatus("in");
      return;
    }
    const href = (await chrome.scripting.executeScript({ target: { tabId }, func: findLoginHref }))?.[0]?.result;
    if (href) await chrome.tabs.update(tabId, { url: href, active: true });
    awaitingLogin = true;
    setLoginStatus("waiting");
  } catch (error) {
    setLoginStatus("unknown", error.message);
  } finally {
    loginBusy = false;
  }
}

$("rulateLoginButton").addEventListener("click", rulateLogin);
$("rulateCheckButton").addEventListener("click", checkRulateLogin);

// Вернулись на дашборд после входа — проверяем сами.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && awaitingLogin) {
    awaitingLogin = false;
    checkRulateLogin();
  }
});

// --------------------------------------------------
// ПЕРЕКЛЮЧЕНИЕ РАЗДЕЛОВ
// --------------------------------------------------

const tabButtons = [...document.querySelectorAll(".tab")];

async function activateTab(button, moveFocus = false) {
  tabButtons.forEach(item => {
    const active = item === button;
    item.classList.toggle("active", active);
    item.setAttribute("aria-selected", String(active));
    item.tabIndex = active ? 0 : -1;
  });

  document.querySelectorAll(".page").forEach(page => {
    const active = page.id === button.dataset.tab;
    page.classList.toggle("active", active);
    page.hidden = !active;
  });

  if (moveFocus) button.focus();

  if (button.dataset.tab === "history") {
    await renderHistory();
  }
}

tabButtons.forEach((button, index) => {
  button.addEventListener("click", () => activateTab(button));

  button.addEventListener("keydown", event => {
    const last = tabButtons.length - 1;
    const target =
      event.key === "ArrowRight" ? tabButtons[index === last ? 0 : index + 1] :
      event.key === "ArrowLeft" ? tabButtons[index === 0 ? last : index - 1] :
      event.key === "Home" ? tabButtons[0] :
      event.key === "End" ? tabButtons[last] : null;

    if (target) {
      event.preventDefault();
      activateTab(target, true);
    }
  });
});

// --------------------------------------------------
// ИНИЦИАЛИЗАЦИЯ
// --------------------------------------------------

async function init() {
  const version = chrome.runtime?.getManifest?.().version;
  if (version) $("appVersion").textContent = `v${version}`;

  await restoreSettings();
  await restoreToolSettings();
  await restoreFolder();
  await renderHistory();

  // Папку автоматически НЕ сканируем.
  // Очередь автоматически НЕ восстанавливаем.

  updateSelection();
}

init().catch(error => {
  $("log").textContent =
    `Ошибка инициализации: ${error.message}`;
});

// ==================================================
// EPUB -> RULATE MARKDOWN
// Порт алгоритма rulate_export.py.
// ==================================================

const toolState = { epubDirectory: null, epubFileHandle: null, epubFileDirectory: null, epubFile: null, epubEntries: [] };

function setToolStatus(id, message, isError = false) {
  const node = $(id);
  node.textContent = message;
  node.classList.toggle("is-error", Boolean(isError));
}

// ZIP читается общим модулем zip-utils.js (лимиты распаковки, проверка границ).
async function readZipEntries(file) {
  const zip = await readZip(file);
  return { entries: zip.map, readEntry: zip.read };
}

function normalizeZipPath(path) {
  const stack = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop(); else stack.push(part);
  }
  return stack.join("/");
}
function dirnameZip(path) { const i = path.lastIndexOf("/"); return i < 0 ? "" : path.slice(0, i); }
function xmlElements(root, localName) { return [...root.getElementsByTagNameNS("*", localName)]; }
function localAttr(element, name) { return element?.getAttribute(name) || ""; }

async function getEpubChapterFiles(zip) {
  const decoder = new TextDecoder("utf-8");
  let opfPath = "";
  try {
    const containerBytes = await zip.readEntry("META-INF/container.xml");
    const container = new DOMParser().parseFromString(decoder.decode(containerBytes), "application/xml");
    if (!container.querySelector("parsererror")) {
      const rootfile = xmlElements(container, "rootfile").find(el => localAttr(el, "full-path"));
      if (rootfile) {
        try { opfPath = decodeURIComponent(localAttr(rootfile, "full-path")); }
        catch (_) { opfPath = localAttr(rootfile, "full-path"); }
      }
    }
  } catch (_) { /* fallback: locate OPF by extension below */ }
  if (!zip.entries.has(opfPath)) opfPath = [...zip.entries.keys()].filter(name => name.toLowerCase().endsWith(".opf")).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0] || "";
  if (!opfPath) throw new Error("В EPUB не найден OPF-файл.");
  const opfBytes = await zip.readEntry(opfPath);
  const opf = new DOMParser().parseFromString(decoder.decode(opfBytes), "application/xml");
  if (opf.querySelector("parsererror")) throw new Error("Не удалось разобрать OPF.");
  const opfDir = dirnameZip(opfPath);
  const manifest = new Map();
  for (const item of xmlElements(opf, "item")) {
    const id = localAttr(item, "id");
    const href = localAttr(item, "href");
    if (!id || !href) continue;
    let decodedHref = href;
    try { decodedHref = decodeURIComponent(href); } catch (_) {}
    manifest.set(id, { id, href: decodedHref, path: normalizeZipPath(`${opfDir}/${decodedHref}`), media: localAttr(item, "media-type"), properties: localAttr(item, "properties") });
  }
  const coverMeta = xmlElements(opf, "meta").find(meta => localAttr(meta, "name").toLowerCase() === "cover");
  const coverId = coverMeta ? localAttr(coverMeta, "content") : "";
  const spine = xmlElements(opf, "spine")[0];
  if (!spine) throw new Error("В OPF не найден spine.");
  const refs = [...spine.children].filter(el => el.localName === "itemref");
  const ordered = [];
  for (const ref of refs) {
    const idref = localAttr(ref, "idref");
    const item = manifest.get(idref);
    if (!item) continue;
    if (!/(html|xhtml)/i.test(item.media)) continue;
    if (/\bnav\b/i.test(item.properties) || /(?:^|\/)nav\.xhtml$/i.test(item.path)) continue;
    ordered.push({ ...item, idref });
  }
  // Первая запись spine исключается, только если она действительно похожа на обложку:
  // по метаданным/имени, по <guide>, по заголовку «Cover/Обложка» или как страница без текста с картинкой.
  if (ordered.length) {
    const first = ordered[0];
    const guideCover = xmlElements(opf, "reference").find(el => localAttr(el, "type").toLowerCase() === "cover");
    let guidePath = "";
    if (guideCover) {
      let href = localAttr(guideCover, "href").split("#")[0];
      try { href = decodeURIComponent(href); } catch (_) {}
      guidePath = normalizeZipPath(`${opfDir}/${href}`);
    }
    const base = first.path.split("/").pop() || "";
    let isCover =
      (coverId && first.id === coverId) ||
      /\bcover-image\b/i.test(first.properties || "") ||
      (guidePath && first.path === guidePath) ||
      /^cover(?:[-_. ]?\w*)?\.(?:xhtml?|html?)$/i.test(base) ||
      /^cover$/i.test(first.id || "");
    if (!isCover) {
      try {
        const raw = decoder.decode(await zip.readEntry(first.path));
        const title = htmlTitle(raw).replace(/\s+/g, " ").trim();
        const textOnly = raw
          .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/&[a-z#0-9]+;/gi, " ")
          .replace(/\s+/g, "");
        isCover = /^(?:cover|обложка)$/i.test(title) || (!textOnly && /<(?:img|svg|image)\b/i.test(raw));
      } catch (_) { /* не удалось проверить — главу оставляем */ }
    }
    if (isCover) ordered.shift();
  }
  return ordered;
}

function htmlTitle(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const selector of ["h1", "h2", "h3", "title"]) {
    const el = doc.querySelector(selector);
    const value = el?.textContent?.replace(/\s+/g, " ").trim();
    if (value) return value;
  }
  return "";
}

// Блоки data-sys переносятся в главы как HTML. Пропускаем их через белый список,
// чтобы из недоверенного EPUB не попали скрипты, обработчики событий и внешние ресурсы.
const SYS_DROP_TAGS = new Set(["script","style","iframe","object","embed","link","meta","base","form","input","button",
  "textarea","select","svg","math","template","noscript","frame","frameset","applet","audio","video","source","img"]);
const SYS_ALLOWED_TAGS = new Set(["div","span","p","br","b","i","em","strong","u","s","small","sub","sup","hr","ul","ol","li",
  "table","thead","tbody","tr","td","th","a","blockquote","h1","h2","h3","h4","h5","h6"]);

function sanitizeSystemBlock(html) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");

  const walk = node => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.COMMENT_NODE) { child.remove(); continue; }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;

      const tag = child.localName;
      if (SYS_DROP_TAGS.has(tag)) { child.remove(); continue; }

      walk(child);

      if (!SYS_ALLOWED_TAGS.has(tag)) { child.replaceWith(...child.childNodes); continue; }

      for (const attribute of [...child.attributes]) {
        const name = attribute.name.toLowerCase();
        const value = attribute.value;
        const allowed =
          name === "data-sys" || name === "class" || name === "title" ||
          (name === "style" && !/(?:url\s*\(|expression|javascript:|@import|behavior|-moz-binding)/i.test(value)) ||
          (name === "href" && tag === "a" && /^(?:https?:\/\/|#)/i.test(value.trim()));
        if (!allowed) child.removeAttribute(attribute.name);
      }
    }
  };

  walk(doc.body);

  return doc.body.innerHTML.trim();
}

function extractSystemBlocks(source) {
  const blocks = [];
  const openDiv = /<div\b[^>]*>/ig;
  let match;
  let output = "";
  let cursor = 0;
  while ((match = openDiv.exec(source))) {
    if (!/\bdata-sys\s*=\s*(?:"[^"]*"|'[^']*')/i.test(match[0])) continue;
    const tokenRe = /<!--[^]*?-->|<\/?div\b[^>]*>/ig;
    tokenRe.lastIndex = match.index;
    let depth = 0, token, end = -1, started = false;
    while ((token = tokenRe.exec(source))) {
      if (/^<!--/.test(token[0])) continue;
      if (/^<\s*\/div/i.test(token[0])) depth--;
      else if (!/\/\s*>$/.test(token[0])) depth++;
      started = true;
      if (started && depth === 0) { end = tokenRe.lastIndex; break; }
    }
    if (end < 0) continue;
    if (match.index < cursor) continue;
    output += source.slice(cursor, match.index);
    let block = source.slice(match.index, end)
      .replace(/\s+data-sys-orig\s*=\s*(?:"[^"]*"|'[^']*')/ig, "")
      .replace(/(?<!\s)\s*\n\s*/g, " ").trim();
    block = sanitizeSystemBlock(block);
    const index = blocks.push(block) - 1;
    output += `\n\nRULATESYSTEMBLOCKTOKEN${index}X\n\n`;
    cursor = end;
    openDiv.lastIndex = end;
  }
  output += source.slice(cursor);
  return { text: output, blocks };
}

const EMPH_MARK_RE = /\u0001(\/?)\s*([ib])\u0002/g;
function restoreEmphasis(line, carried) {
  const stack = [...carried];
  let result = "";
  let pos = 0;
  for (const match of line.matchAll(EMPH_MARK_RE)) {
    result += line.slice(pos, match.index);
    pos = match.index + match[0].length;
    const closing = Boolean(match[1]);
    const name = match[2];
    if (!closing) { stack.push(name); result += `<${name}>`; }
    else if (stack.includes(name)) {
      const reopen = [];
      while (stack.length) {
        const top = stack.pop();
        result += `</${top}>`;
        if (top === name) break;
        reopen.push(top);
      }
      for (const top of reopen.reverse()) { stack.push(top); result += `<${top}>`; }
    }
  }
  result += line.slice(pos);
  const openAtEnd = [...stack];
  result += [...stack].reverse().map(name => `</${name}>`).join("");
  result = result.replace(/<([ib])>\s*<\/\1>/g, "");
  return [result, openAtEnd];
}

function htmlToRulateText(html) {
  const held = extractSystemBlocks(html);
  let text = held.text
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/ig, "")
    .replace(/<(em|i|strong|b)\b[^>]*>/ig, (_m, tag) => `\u0001${/^(em|i)$/i.test(tag) ? "i" : "b"}\u0002`)
    .replace(/<\/(em|i|strong|b)\s*>/ig, (_m, tag) => `\u0001/${/^(em|i)$/i.test(tag) ? "i" : "b"}\u0002`)
    .replace(/<\/(p|div|h[1-6]|li|blockquote)\s*>/ig, "\n\n")
    .replace(/<br\s*\/?>/ig, "\n")
    .replace(/<hr\s*\/?>/ig, "\n***\n")
    .replace(/<[^>]+>/g, "");
  // Служебные маркеры защищаем от HTML-парсера: управляющие символы в них
  // могут быть заменены при декодировании сущностей.
  text = text.replace(/\u0001(\/?)\s*([ib])\u0002/g, (_m, slash, tag) => `RULATEEMPH${slash ? "CLOSE" : "OPEN"}${tag.toUpperCase()}TOKEN`);
  const decoder = document.createElement("textarea");
  decoder.innerHTML = text;
  text = decoder.value.replace(/RULATEEMPHOPEN([IB])TOKEN/g, (_m, tag) => `\u0001${tag.toLowerCase()}\u0002`)
    .replace(/RULATEEMPHCLOSE([IB])TOKEN/g, (_m, tag) => `\u0001/${tag.toLowerCase()}\u0002`);
  const lines = [];
  let carried = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.replace(/\u0001\/?[ib]\u0002/g, "").trim()) { carried = []; continue; }
    const sysMatch = line.match(/^RULATESYSTEMBLOCKTOKEN(\d+)X$/);
    if (sysMatch) { lines.push(line); continue; }
    let safe = line.replace(/</g, "&lt;");
    if (/^\[[^\]\n]+\]:[ \t]*<?\S+?>?(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/.test(safe)) safe = `\\${safe}`;
    const restored = restoreEmphasis(safe, carried);
    lines.push(restored[0]);
    carried = restored[1];
  }
  let result = lines.join("\n");
  held.blocks.forEach((block, index) => { result = result.replace(`RULATESYSTEMBLOCKTOKEN${index}X`, block); });
  return result.replace(/\n{3,}/g, "\n\n").trim();
}

function paymentForChapter(mode, chapterIndex, paidFrom) {
  if (mode === "all_free") return "0";
  if (mode === "paid_from") return chapterIndex >= paidFrom ? "1" : "0";
  return "1";
}

async function convertEpubFile(file, onChunk = null) {
  const zip = await readZipEntries(file);
  const chapterFiles = await getEpubChapterFiles(zip);
  if (!chapterFiles.length) throw new Error("В EPUB не найдено глав в OPF spine после исключения служебных записей.");
  const paymentMode = $("paymentMode").value;
  const paidFromRaw = Number($("paidFrom").value);
  const paidFrom = Number.isFinite(paidFromRaw) && paidFromRaw >= 1 ? paidFromRaw - 1 : 0;
  const chunkSize = Math.max(1, Number($("chunkSize")?.value || 200));
  const volumeRules = [];
  for (const line of $("volumeRules").value.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s*=\s*(.*?)\s*$/);
    if (match && match[2]) volumeRules.push([Math.max(0, Number(match[1]) - 1), match[2]]);
  }
  volumeRules.sort((a,b)=>a[0]-b[0]);
  const base = file.name.replace(/\.epub$/i, "");
  const totalChunks = Math.ceil(chapterFiles.length / chunkSize);
  const outputs = onChunk ? null : [];
  let chunk = [], chunkIndex = 0;
  for (let index = 0; index < chapterFiles.length; index++) {
    const item = chapterFiles[index];
    setToolStatus("convertStatus", `Читаю главу ${index + 1} из ${chapterFiles.length}…`);
    const raw = new TextDecoder("utf-8").decode(await zip.readEntry(item.path));
    const title = htmlTitle(raw).replace(/:\|:/g, " ").trim() || `Глава ${index + 1}`;
    let body = raw.replace(/<\?xml[^>]*\?>/ig, "").replace(/<!DOCTYPE[^>]*>/ig, "");
    body = body.replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/i, "");
    body = body.replace(/<h[1-3]\b[^>]*>[\s\S]*?<\/h[1-3]\s*>/i, "");
    const text = htmlToRulateText(body).replace(/\n{3,}/g, "\n\n").trim();
    let volume = "";
    for (const [chapterStart, name] of volumeRules) { if (index >= chapterStart) volume = name; else break; }
    chunk.push(` # [${title} :|: :|: ${paymentForChapter(paymentMode, index, paidFrom)} :|: ${volume}]\n${text}\n`);
    if (chunk.length >= chunkSize || index === chapterFiles.length - 1) {
      chunkIndex++;
      const output = {
        name: totalChunks === 1 ? `${base}.md` : `${base}_part${chunkIndex}.md`,
        content: chunk.join("").replace(/xml version='[^']+' encoding='[^']+'?/g, "").replace(/<[a-zA-Z][^<>]*>/g, tag => tag.replace(/\sxmlns(?::[\w-]+)?="[^"]*"/g, ""))
      };
      if (onChunk) await onChunk(output, chunkIndex, totalChunks);
      else outputs.push(output);
      chunk = [];
    }
  }
  return onChunk ? {count:totalChunks, chapters:chapterFiles.length} : outputs;
}

// Рекурсивный поиск EPUB с сохранением родительской папки каждого файла.
async function scanEpubDirectory(directory, prefix = "") {
  const result = [];
  for await (const [name, entry] of directory.entries()) {
    const relativePath = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === "directory") {
      result.push(...await scanEpubDirectory(entry, relativePath));
    } else if (entry.kind === "file" && name.toLowerCase().endsWith(".epub")) {
      result.push({ handle: entry, directory, relativePath });
    }
  }
  return result;
}

// ---- UI events ----
$("paymentMode").addEventListener("change", () => {
  $("paidFrom").disabled = $("paymentMode").value !== "paid_from";
});
$("chooseEpubFolder").addEventListener("click", async () => {
  try {
    if (!window.showDirectoryPicker) throw new Error("Выбор папки поддерживается в актуальном Chrome/Chromium.");
    const directory = await window.showDirectoryPicker({ mode: "readwrite" });
    // Если рядом есть версия _split.epub, оригинал скрываем: для конвертации нужна разделённая.
    const allEpubs = await scanEpubDirectory(directory);
    const knownPaths = new Set(allEpubs.map(item => item.relativePath));
    const epubFiles = allEpubs.filter(item => /_split\.epub$/i.test(item.relativePath) ||
      !knownPaths.has(item.relativePath.replace(/\.epub$/i, "_split.epub")));
    epubFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath, "ru", { numeric: true }));
    toolState.epubDirectory = directory;
    toolState.epubEntries = epubFiles;
    toolState.epubFileHandle = null;
    toolState.epubFileDirectory = null;
    toolState.epubFile = null;
    const select = $("epubFileSelect");
    select.replaceChildren();
    select._epubHandles = new Map(epubFiles.map(item => [item.relativePath, item]));
    if (!epubFiles.length) {
      select.disabled = true;
      const option = document.createElement("option");
      option.textContent = "В выбранной папке нет EPUB-файлов";
      select.append(option);
      $("convertEpub").disabled = true;
      setToolStatus("epubInfo", `Папка выбрана: ${directory.name}. EPUB-файлы не найдены.`);
    } else {
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "Выбери EPUB-файл…";
      select.append(placeholder);
      for (const item of epubFiles) {
        const option = document.createElement("option");
        option.value = item.relativePath;
        option.textContent = item.relativePath + (/_split\.epub$/i.test(item.relativePath) ? " · после EPUB-сплиттера" : "");
        select.append(option);
      }
      select.disabled = false;
      if (epubFiles.length === 1) {
        select.value = epubFiles[0].relativePath;
        toolState.epubFileHandle = epubFiles[0].handle;
        toolState.epubFileDirectory = epubFiles[0].directory;
        toolState.epubFile = await epubFiles[0].handle.getFile();
        $("convertEpub").disabled = false;
        setToolStatus("epubInfo", `${directory.name} / ${epubFiles[0].relativePath} · ${(toolState.epubFile.size / 1048576).toFixed(2)} МБ. Найдено EPUB: ${epubFiles.length}.`);
      } else {
        $("convertEpub").disabled = true;
        setToolStatus("epubInfo", `Папка выбрана: ${directory.name}. EPUB-файлов: ${epubFiles.length}.`);
      }
    }
    setToolStatus("convertStatus", "");
  } catch (error) {
    if (error.name !== "AbortError") setToolStatus("epubInfo", `Ошибка выбора папки: ${error.message}`, true);
  }
});

$("epubFileSelect").addEventListener("change", async event => {
  const selected = event.target._epubHandles?.get(event.target.value);
  toolState.epubFileHandle = selected?.handle || null;
  toolState.epubFileDirectory = selected?.directory || null;
  toolState.epubFile = selected ? await selected.handle.getFile() : null;
  $("convertEpub").disabled = !toolState.epubFile;
  setToolStatus("epubInfo", toolState.epubFile
    ? `${toolState.epubDirectory.name} / ${selected.relativePath} · ${(toolState.epubFile.size / 1048576).toFixed(2)} МБ`
    : "Файл не выбран.");
  setToolStatus("convertStatus", "");
});

// «Файл не найден» при записи почти всегда означает слишком длинный полный путь (лимит Windows — 260 символов,
// а Chrome пишет через временный файл с суффиксом .crswap).
function explainFsError(error, fileName) {
  if (error?.name === "NotFoundError") {
    return new Error(
      `Не удалось записать «${fileName}»: система не нашла путь. Чаще всего причина — слишком длинный полный путь ` +
      "к файлу (в Windows лимит 260 символов, и временный файл записи тоже в него входит). " +
      "Сократи название папки или перенеси книгу ближе к корню диска."
    );
  }
  return error;
}

async function writeFileInDirectory(directory, name, data) {
  try {
    const handle = await directory.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(data);
    await writable.close();
    return handle;
  } catch (error) {
    throw explainFsError(error, name);
  }
}

async function ensureWritePermission(directory) {
  const permission = await directory.queryPermission({ mode: "readwrite" });
  if (permission !== "granted") {
    const requested = await directory.requestPermission({ mode: "readwrite" });
    if (requested !== "granted") throw new Error("Нет разрешения на запись в папку с EPUB.");
  }
}

// Номер прогона: если файл уже есть, результат получает суффикс _r2, _r3 … и ничего не затирается.
function withRun(name, run) {
  return run <= 1 ? name : name.replace(/((?:_part\d+)?(?:_split)?\.md)$/i, `_r${run}$1`);
}

async function findFreeRun(directory, name) {
  for (let run = 1; run < 1000; run++) {
    try {
      await directory.getFileHandle(withRun(name, run));
    } catch (error) {
      if (error.name === "NotFoundError") return run;
      throw error;
    }
  }
  throw new Error(`Не удалось подобрать свободное имя для ${name}.`);
}

async function writeMarkdown(directory, name, content) {
  await writeFileInDirectory(directory, name, new Blob([content], { type: "text/markdown;charset=utf-8" }));
}

$("convertEpub").addEventListener("click", async () => {
  if (!toolState.epubFile || !toolState.epubFileDirectory) return;
  $("convertEpub").disabled = true;
  try {
    await ensureWritePermission(toolState.epubFileDirectory);
    const files = await convertEpubFile(toolState.epubFile);
    const run = await findFreeRun(toolState.epubFileDirectory, files[0].name);
    for (const output of files) await writeMarkdown(toolState.epubFileDirectory, withRun(output.name, run), output.content);
    setToolStatus("convertStatus", `Готово: создано MD-файлов — ${files.length}. Сохранено рядом с EPUB${run > 1 ? ` (файлы с такими именами уже были, добавлен суффикс _r${run}; старые не тронуты)` : ""}. Главы — в порядке spine.`);
  } catch (error) {
    setToolStatus("convertStatus", `Ошибка конвертации/сохранения: ${error.message}`, true);
  } finally { $("convertEpub").disabled = !toolState.epubFile; }
});

// ==================================================
// Самостоятельная вкладка EPUB Splitter: сканирование папки и сохранение рядом с источником.
// ==================================================
let standaloneSplitDirectory = null;
let standaloneSplitEntries = [];
let standaloneSplitBusy = false;

function standaloneSplitLog(message) {
  const node = $("standaloneSplitLog");
  if (!node) return;
  node.textContent += `${node.textContent ? "\n" : ""}[${new Date().toLocaleTimeString("ru-RU")}] ${message}`;
  node.scrollTop = node.scrollHeight;
}

function standaloneSplitSettings() {
  const settings = {
    splitThreshold: Number($("standaloneSplitThreshold").value),
    targetSize: Number($("standaloneSplitTarget").value),
    minPartSize: Number($("standaloneSplitMinimum").value)
  };
  if (Object.values(settings).some(value => !Number.isFinite(value) || value < 1)) {
    throw new Error("Все настройки сплиттера должны быть положительными числами.");
  }
  return settings;
}

$("standaloneSplitChoose").addEventListener("click", async () => {
  try {
    standaloneSplitDirectory = await window.showDirectoryPicker({ mode: "readwrite" });
    $("standaloneSplitFolder").textContent = `Выбрана папка: ${standaloneSplitDirectory.name}`;
    $("standaloneSplitScan").disabled = false;
    $("standaloneSplitRun").disabled = true;
    standaloneSplitEntries = [];
    $("standaloneSplitFiles").textContent = "Нажми «Сканировать EPUB».";
  } catch (error) {
    if (error.name !== "AbortError") $("standaloneSplitStatus").textContent = `Ошибка выбора папки: ${error.message}`;
  }
});

$("standaloneSplitScan").addEventListener("click", async () => {
  if (!standaloneSplitDirectory || standaloneSplitBusy) return;
  try {
    const permission = await standaloneSplitDirectory.queryPermission({ mode: "readwrite" });
    if (permission !== "granted" && await standaloneSplitDirectory.requestPermission({ mode: "readwrite" }) !== "granted") {
      throw new Error("Нет разрешения на чтение и запись выбранной папки.");
    }
    standaloneSplitEntries = (await scanEpubDirectory(standaloneSplitDirectory)).filter(item => !/_split\.epub$/i.test(item.relativePath));
    $("standaloneSplitFiles").textContent = standaloneSplitEntries.length
      ? standaloneSplitEntries.map((entry, index) => `${index + 1}. ${entry.relativePath}`).join("\n")
      : "В выбранной папке EPUB-файлы не найдены.";
    $("standaloneSplitFiles").style.whiteSpace = "pre-wrap";
    $("standaloneSplitRun").disabled = !standaloneSplitEntries.length;
    $("standaloneSplitStatus").textContent = `Найдено EPUB: ${standaloneSplitEntries.length}.`;
    standaloneSplitLog(`Сканирование завершено. Найдено EPUB: ${standaloneSplitEntries.length}.`);
  } catch (error) {
    $("standaloneSplitStatus").textContent = `Ошибка сканирования: ${error.message}`;
  }
});

$("standaloneSplitRun").addEventListener("click", async () => {
  if (standaloneSplitBusy || !standaloneSplitEntries.length) return;
  let settings;
  try { settings = standaloneSplitSettings(); }
  catch (error) { $("standaloneSplitStatus").textContent = error.message; return; }
  standaloneSplitBusy = true;
  $("standaloneSplitChoose").disabled = true;
  $("standaloneSplitScan").disabled = true;
  $("standaloneSplitRun").disabled = true;
  $("standaloneSplitLog").textContent = "";
  $("standaloneSplitProgress").value = 0;
  const summary = { split: 0, unchanged: 0, failed: 0 };
  try {
    for (let index = 0; index < standaloneSplitEntries.length; index++) {
      const entry = standaloneSplitEntries[index];
      const file = await entry.handle.getFile();
      $("standaloneSplitStatus").textContent = `Обработка ${index + 1}/${standaloneSplitEntries.length}: ${entry.relativePath}`;
      standaloneSplitLog(`Начата обработка: ${entry.relativePath}`);
      try {
        const result = await splitEpubFile(file, settings, {
          onProgress: value => {
            const within = Math.max(0, Math.min(100, Number(value) || 0));
            const overall = Math.round(((index + within / 100) / standaloneSplitEntries.length) * 100);
            $("standaloneSplitProgress").value = overall;
            $("standaloneSplitPercent").textContent = `${overall}%`;
          },
          onLog: message => standaloneSplitLog(message)
        });
        if (!result.stats.splitChapters) {
          summary.unchanged++;
          standaloneSplitLog(`Разделение не требуется — файл не создан: ${entry.relativePath}`);
        } else {
          const name = result.filename || file.name.replace(/\.epub$/i, "") + "_split.epub";
          await writeFileInDirectory(entry.directory, name, result.blob);
          summary.split++;
          standaloneSplitLog(`Сохранено рядом с источником: ${name}; разделено глав: ${result.stats.splitChapters}.`);
        }
      } catch (error) {
        summary.failed++;
        standaloneSplitLog(`ОШИБКА ${entry.relativePath}: ${error.message}`);
      }
      const overall = Math.round(((index + 1) / standaloneSplitEntries.length) * 100);
      $("standaloneSplitProgress").value = overall;
      $("standaloneSplitPercent").textContent = `${overall}%`;
    }
    $("standaloneSplitStatus").textContent = `Готово. Разделено: ${summary.split}; без изменений: ${summary.unchanged}; ошибок: ${summary.failed}.`;
    standaloneSplitLog(`Итог: разделено ${summary.split}; без изменений ${summary.unchanged}; ошибок ${summary.failed}.`);
  } finally {
    standaloneSplitBusy = false;
    $("standaloneSplitChoose").disabled = false;
    $("standaloneSplitScan").disabled = !standaloneSplitDirectory;
    $("standaloneSplitRun").disabled = !standaloneSplitEntries.length;
  }
});

// ==================================================
// v2.1.4 — ВЫБОРОЧНАЯ ПАКЕТНАЯ ОБРАБОТКА
// Использует convertEpubFile(), splitEpubFile(), uploadToRulate(), extractBookId(), dbGet/dbSet().
// Их алгоритмы намеренно не изменяются.
// ==================================================

const batchState = {
  directory: null,
  books: [],
  busy: false,
  stopRequested: false
};

function batchSetStatus(message, isError = false) {
  const node = $("batchOperationStatus");
  if (!node) return;
  node.textContent = message;
  node.classList.toggle("is-error", Boolean(isError));
}

let batchLogTimer = null;

function batchLog(message) {
  const node = $("batchLog");
  if (!node) return;
  const line = `[${new Date().toLocaleString("ru-RU")}] ${message}`;
  const lines = (node.textContent === "Журнал пока пуст." ? [] : node.textContent.split("\n"));
  lines.push(line);
  node.textContent = lines.slice(-1500).join("\n");
  clearTimeout(batchLogTimer);
  batchLogTimer = setTimeout(() => dbSet("batchLog", node.textContent).catch(() => {}), 1000);
}

function batchTitleFromPath(path) {
  const file = path.split("/").pop() || path;
  return file.replace(/\.(epub|md)$/i, "")
    .replace(/(?:[_-](?:part|split)\d*|part\d+)$/i, "")
    .replace(/(?:^|[_\s-])\d{6}(?=$|[_\s-])/g, " ")
    .replace(/[_-]+/g, " ").trim() || file;
}

function batchUniqueKey(id, path) {
  if (id) return `id:${id}`;
  const normalized = path.replace(/\\/g, "/");
  const parent = normalized.includes("/") ? normalized.slice(0, normalized.lastIndexOf("/")) : "";
  const stem = batchTitleFromPath(normalized);
  return `unknown:${parent}/${stem.toLocaleLowerCase("ru")}`;
}

async function batchScanAll(directory, prefix = "") {
  const found = [];
  for await (const [name, entry] of directory.entries()) {
    const relativePath = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === "directory") {
      found.push(...await batchScanAll(entry, relativePath));
    } else if (entry.kind === "file" && (/\.md$/i.test(name) || (/\.epub$/i.test(name) && !/_split\.epub$/i.test(name)))) {
      found.push({
        kind: name.toLowerCase().endsWith(".epub") ? "epub" : "md",
        handle: entry,
        directory,
        relativePath,
        name
      });
    }
  }
  return found;
}

async function batchPersist() {
  const serializable = batchState.books.map(book => ({
    key: book.key,
    id: book.id,
    title: book.title,
    selected: book.selected,
    doEpubSplit: book.doEpubSplit,
    doMd: book.doMd,
    doPublish: book.doPublish,
    status: book.status,
    epubs: book.epubs,
    mds: book.mds
  }));
  await dbSet("batchQueue", serializable);
  if (batchState.directory) await dbSet("batchDirectory", batchState.directory);
}

let batchStarting = false;

function batchUpdateButtons() {
  const chosen = batchState.books.some(book => book.selected);
  $("batchStart").disabled = batchState.busy || batchStarting || !chosen;
  $("batchStop").disabled = !batchState.busy;
}

function batchStatusClass(status = "") {
  if (/^Ошибка/i.test(status)) return "danger";
  if (/^Выполняется/i.test(status)) return "info";
  if (/^(Готово|Все MD уже)/i.test(status)) return "success";
  if (/^Остановлено/i.test(status)) return "warn";
  return "neutral";
}

function batchRender() {
  const body = $("batchBooksBody");
  body.replaceChildren();
  if (!batchState.books.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 7;
    cell.className = "empty";
    cell.textContent = "Книги ещё не добавлены. Выбери папку и нажми «Найти книги».";
    row.append(cell); body.append(row); batchUpdateButtons(); return;
  }
  for (const book of batchState.books) {
    const row = document.createElement("tr");
    const addCheck = (checked, onChange, label) => {
      const cell = document.createElement("td");
      const input = document.createElement("input");
      input.type = "checkbox"; input.checked = Boolean(checked);
      input.disabled = batchState.busy; input.setAttribute("aria-label", label);
      input.addEventListener("change", () => { onChange(input.checked); batchPersist(); batchUpdateButtons(); });
      cell.append(input); row.append(cell);
    };
    addCheck(book.selected, value => { book.selected = value; }, `Выбрать ${book.title}`);
    const idCell = document.createElement("td");
    const idInput = document.createElement("input");
    idInput.type = "text"; idInput.inputMode = "numeric"; idInput.maxLength = 6;
    idInput.placeholder = "ID RuLate"; idInput.value = book.id || ""; idInput.disabled = batchState.busy;
    idInput.className = "batch-id-input";
    idInput.setAttribute("aria-label", `ID RuLate: ${book.title}`);
    idInput.addEventListener("change", () => {
      const value = idInput.value.trim();
      if (value && !/^\d{6}$/.test(value)) {
        idInput.setAttribute("aria-invalid", "true");
        batchSetStatus("ID должен состоять ровно из шести цифр.", true);
        idInput.value = book.id || "";
        return;
      }
      idInput.removeAttribute("aria-invalid");
      book.id = value;
      if (value) {
        const duplicate = batchState.books.find(other => other !== book && other.id === value);
        if (duplicate) {
          duplicate.epubs.push(...book.epubs); duplicate.mds.push(...book.mds);
          duplicate.selected ||= book.selected; duplicate.doEpubSplit ||= book.doEpubSplit;
          duplicate.doMd ||= book.doMd; duplicate.doPublish ||= book.doPublish;
          batchState.books = batchState.books.filter(other => other !== book);
        } else book.key = batchUniqueKey(value, book.key);
      }
      batchPersist(); batchRender();
    });
    idCell.append(idInput); row.append(idCell);
    const titleCell = document.createElement("td");
    titleCell.textContent = book.title;
    titleCell.title = [...book.epubs.map(x => x.relativePath), ...book.mds.map(x => x.relativePath)].join("\n");
    row.append(titleCell);
    addCheck(book.doEpubSplit, value => { book.doEpubSplit = value; }, `EPUB Splitter: ${book.title}`);
    addCheck(book.doMd, value => { book.doMd = value; }, `EPUB в MD: ${book.title}`);
    addCheck(book.doPublish, value => { book.doPublish = value; }, `Опубликовать: ${book.title}`);
    const statusCell = document.createElement("td");
    const chip = document.createElement("span");
    const statusText = book.status || "Ожидает";
    chip.className = `chip chip-${batchStatusClass(statusText)}`;
    chip.textContent = statusText;
    statusCell.append(chip); row.append(statusCell);
    body.append(row);
  }
  batchUpdateButtons();
}

function batchPartSort(a, b) {
  const get = item => {
    const name = item.file?.name || item.name || item.relativePath?.split("/").pop() || "";
    const match = name.match(/(?:^|[_-])part(\d+)\.md$/i) || name.match(/^part(\d+)\.md$/i);
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  };
  const na = get(a), nb = get(b);
  return na - nb || (a.relativePath || a.file?.name || "").localeCompare(b.relativePath || b.file?.name || "", "ru", {numeric:true});
}

// Исходные MD книги для публикации: без служебных файлов старых версий (_final_part),
// без несплитованной копии, если рядом есть _split, и только последний прогон (_rN) каждого файла.
function pickSourceMds(entries) {
  const paths = new Set(entries.map(entry => entry.relativePath));
  const normalized = entry => entry.relativePath.replace(/_r\d+(?=(?:_part\d+)?(?:_split)?\.md$)/i, "");
  const runOf = entry => Number(entry.relativePath.match(/_r(\d+)(?=(?:_part\d+)?(?:_split)?\.md$)/i)?.[1] || 1);
  const candidates = entries.filter(entry => {
    const name = entry.relativePath.split("/").pop();
    if (/_final(?:_r\d+)?_part\d+\.md$/i.test(name)) return false;
    if (!/_split\.md$/i.test(name) && paths.has(entry.relativePath.replace(/\.md$/i, "_split.md"))) return false;
    return true;
  });
  const best = new Map();
  for (const entry of candidates) {
    const key = normalized(entry);
    if (!best.has(key) || runOf(entry) > runOf(best.get(key))) best.set(key, entry);
  }
  return [...best.values()];
}

async function batchWriteMarkdown(directory, name, content, overwrite = false) {
  await ensureWritePermission(directory);
  if (!overwrite) {
    try { await directory.getFileHandle(name); throw new Error(`Файл ${name} уже существует. Чтобы не затереть исходник, разделение остановлено.`); }
    catch (error) { if (error.name !== "NotFoundError") throw error; }
  }
  return writeFileInDirectory(directory, name, new Blob([content], {type:"text/markdown;charset=utf-8"}));
}

async function batchChooseFolder() {
  try {
    const directory = await window.showDirectoryPicker({ mode: "readwrite" });
    batchState.directory = directory;
    $("batchFolderName").textContent = `Выбрана папка: ${directory.name}`;
    $("batchScanFolder").disabled = false;
    await batchPersist();
    batchSetStatus("Папка выбрана. Нажми «Найти книги».");
  } catch (error) {
    if (error.name !== "AbortError") batchSetStatus(`Ошибка выбора папки: ${error.message}`, true);
  }
}

async function batchScanFolder() {
  if (!batchState.directory || batchState.busy) return;
  $("batchScanFolder").disabled = true;
  $("batchScanStatus").textContent = "Сканирование EPUB и MD…";
  try {
    const permission = await batchState.directory.queryPermission({ mode: "readwrite" });
    if (permission !== "granted") {
      const granted = await batchState.directory.requestPermission({ mode: "readwrite" });
      if (granted !== "granted") throw new Error("Нет разрешения на чтение и запись в выбранную папку.");
    }
    const entries = await batchScanAll(batchState.directory);
    const map = new Map();
    for (const entry of entries) {
      // ID берём только из имени файла: имя папки (например, дата 202412) легко принять за ID книги.
      const id = extractBookId(entry.name);
      const key = batchUniqueKey(id, entry.relativePath);
      if (!map.has(key)) {
        map.set(key, {
          key, id, title: batchTitleFromPath(entry.relativePath),
          selected: false, doEpubSplit: true, doMd: true, doPublish: true,
          status: "Ожидает", epubs: [], mds: []
        });
      }
      const book = map.get(key);
      if (entry.kind === "epub") book.epubs.push(entry);
      else book.mds.push(entry);
      if (book.title.length < 3) book.title = batchTitleFromPath(entry.relativePath);
    }
    const previous = [...batchState.books];
    batchState.books = [...map.values()].map(book => {
      if (!book.epubs.length) { book.doEpubSplit = false; book.doMd = false; }
      const paths = new Set([...book.epubs, ...book.mds].map(item => item.relativePath));
      const old = previous.find(candidate => candidate.key === book.key ||
        [...candidate.epubs, ...candidate.mds].some(item => paths.has(item.relativePath)));
      return old ? { ...book, id: old.id || book.id, key: old.id ? `id:${old.id}` : book.key,
        selected: old.selected, doEpubSplit: old.doEpubSplit ?? book.doEpubSplit, doMd: old.doMd,
        doPublish: old.doPublish, status: old.status } : book;
    }).sort((a, b) => (a.id || "~~~~").localeCompare(b.id || "~~~~", "ru", { numeric: true }) || a.title.localeCompare(b.title, "ru"));
    $("batchScanStatus").textContent = `Найдено книг: ${batchState.books.length}; EPUB: ${entries.filter(x => x.kind === "epub").length}; MD: ${entries.filter(x => x.kind === "md").length}.`;
    await batchPersist();
    batchRender();
    batchSetStatus("Отметь книги и этапы, затем нажми «Запустить отмеченные операции».");
    batchLog(`Сканирование завершено: ${batchState.books.length} книг.`);
  } catch (error) {
    $("batchScanStatus").textContent = `Ошибка сканирования: ${error.message}`;
  } finally {
    $("batchScanFolder").disabled = false;
  }
}

function batchAddManual() {
  $("batchManualId").value = "";
  $("batchManualTitle").value = "";
  $("batchManualError").textContent = "";
  $("batchManualDialog").showModal();
  $("batchManualId").focus();
}

async function batchManualSubmit() {
  const id = $("batchManualId").value.trim();
  const error = $("batchManualError");
  error.textContent = "";
  if (!/^\d{6}$/.test(id)) {
    error.textContent = "ID должен состоять ровно из шести цифр.";
    $("batchManualId").setAttribute("aria-invalid", "true");
    $("batchManualId").focus();
    return;
  }
  $("batchManualId").removeAttribute("aria-invalid");
  if (batchState.books.some(book => book.id === id)) {
    error.textContent = "Книга с таким ID уже есть в списке.";
    return;
  }
  const title = $("batchManualTitle").value.trim() || `Книга ${id}`;
  try {
    const directory = await window.showDirectoryPicker({ mode: "readwrite" });
    const permission = await directory.queryPermission({ mode: "readwrite" });
    if (permission !== "granted" && await directory.requestPermission({ mode: "readwrite" }) !== "granted") {
      throw new Error("Нет разрешения на чтение и запись выбранной папки.");
    }
    const entries = await batchScanAll(directory);
    if (!entries.length) throw new Error("В выбранной папке нет EPUB- или MD-файлов.");
    batchState.books.push({ key: batchUniqueKey(id, `manual-${Date.now()}`), id, title, selected: true,
      doEpubSplit: true, doMd: true, doPublish: true, status: "Добавлена вручную",
      epubs: entries.filter(item => item.kind === "epub"),
      mds: entries.filter(item => item.kind === "md") });
    await batchPersist();
    batchRender();
    batchLog(`Вручную добавлена книга ${title} (ID ${id}), файлов: ${entries.length}.`);
    $("batchManualDialog").close();
  } catch (failure) {
    if (failure.name !== "AbortError") error.textContent = `Не удалось добавить книгу: ${failure.message}`;
  }
}

async function batchWriteEpub(directory, name, blob) {
  await ensureWritePermission(directory);
  return writeFileInDirectory(directory, name, blob);
}

async function batchPrepareEpub(entry, prefix, settings, bookId) {
  const sourceFile = await entry.handle.getFile();
  if (!entry._splitPrepared) {
    const result = await splitEpubFile(sourceFile, settings, {
      onProgress: value => batchSetStatus(`${prefix}: EPUB Splitter ${entry.relativePath} — ${Math.round(value)}%…`),
      onLog: message => batchLog(`${prefix}: ${message}`)
    });
    entry._splitPrepared = true;
    if (result.stats.splitChapters > 0) {
      // Копия _split.epub нужна только для справки (конвертация берёт данные из памяти), поэтому имя короткое.
      const name = `${bookId}_split.epub`;
      const conversionFile = new File([result.blob], sourceFile.name, { type: "application/epub+zip", lastModified: sourceFile.lastModified });
      try {
        const handle = await batchWriteEpub(entry.directory, name, result.blob);
        await handle.getFile();
        batchLog(`${prefix}: EPUB разделён (${result.stats.splitChapters} глав), копия сохранена как ${name}.`);
        return { ...entry, handle, file: conversionFile, name, relativePath: entry.relativePath.replace(/[^/]+$/, name) };
      } catch (error) {
        batchLog(`${prefix}: ⚠ EPUB разделён (${result.stats.splitChapters} глав), но копию ${name} сохранить не удалось: ${error.message} Работа продолжается без копии.`);
        return { ...entry, file: conversionFile };
      }
    }
    batchLog(`${prefix}: EPUB Splitter — разделение не требуется, используется исходный файл ${entry.relativePath}.`);
  }
  return { ...entry, file: sourceFile };
}

async function batchDropAlreadySent(items) {
  const states = await getFileStates();
  const fresh = [];
  for (const item of items) {
    const saved = await findSavedState(states, item);
    if (!["submitted", "verified"].includes(saved?.state)) fresh.push(item);
  }
  return fresh;
}

async function batchRunBook(book, bookIndex, totalBooks) {
  if (!book.id || !/^\d{6}$/.test(book.id)) throw new Error("Не указан корректный шестизначный ID RuLate.");
  if (!book.doEpubSplit && !book.doMd && !book.doPublish) throw new Error("Для книги не отмечена ни одна операция.");
  const prefix = `[${bookIndex}/${totalBooks}] ${book.title} (${book.id})`;
  const convertedFiles = [];
  let sourceEpubs = [...book.epubs];
  if (book.doEpubSplit) {
    if (!sourceEpubs.length) throw new Error("Отмечен EPUB Splitter, но EPUB для книги не найден.");
    const settings = standaloneSplitSettings();
    const prepared = [];
    for (const entry of sourceEpubs) prepared.push(await batchPrepareEpub(entry, prefix, settings, book.id));
    sourceEpubs = prepared;
  }

  if (book.doMd) {
    if (!sourceEpubs.length) throw new Error("Отмечена EPUB → MD, но EPUB для книги не найден.");
    for (const epubEntry of sourceEpubs) {
      batchSetStatus(`${prefix}: конвертация ${epubEntry.relativePath}…`);
      const epubFile = epubEntry.file || await epubEntry.handle.getFile();
      let run = 1;
      await convertEpubFile(epubFile, async (output, partIndex, partTotal) => {
        // Существующие MD не перезаписываем: при совпадении имён результат получает суффикс _rN.
        if (partIndex === 1) run = await findFreeRun(epubEntry.directory, output.name);
        const outName = withRun(output.name, run);
        batchSetStatus(`${prefix}: сохраняю ${outName} (${partIndex}/${partTotal})…`);
        await batchWriteMarkdown(epubEntry.directory, outName, output.content, false);
        const handle = await epubEntry.directory.getFileHandle(outName);
        const file = await handle.getFile();
        convertedFiles.push({file, handle, directory:epubEntry.directory, relativePath:`${epubEntry.relativePath.replace(/[^/]+$/, "")}${outName}`, bookId:book.id, selected:true, state:"unknown", details:""});
      });
    }
    if (!convertedFiles.length) throw new Error("Конвертер не создал MD-файлы.");
  }

  if (book.doPublish) {
    let publishFiles = convertedFiles;
    if (!book.doMd) {
      // Только публикация: берём готовые MD книги (последний прогон каждого файла).
      publishFiles = [];
      for (const entry of pickSourceMds(book.mds)) {
        const file = await entry.handle.getFile();
        publishFiles.push({file, handle:entry.handle, directory:entry.directory, relativePath:entry.relativePath, bookId:book.id, selected:true, state:"unknown", details:""});
      }
    }
    if (!publishFiles.length) throw new Error("Отмечена публикация, но готовые MD-файлы не найдены.");
    publishFiles = [...publishFiles].sort(batchPartSort);
    if ($("subscription").checked && (!/^\d+(\.\d+)?$/.test($("price").value) || Number($("price").value) < 0)) throw new Error("Укажи корректную стоимость подписки.");
    const savedStates = await getFileStates();
    const pending = [];
    for (const item of publishFiles) {
      const saved = await findSavedState(savedStates, item);
      if (!["submitted", "verified"].includes(saved?.state)) pending.push(item);
    }
    const skipped = publishFiles.length - pending.length;
    if (!pending.length) { batchLog(`${prefix}: все ${skipped} MD уже отправлены или подтверждены, пропуск.`); return "Все MD уже отправлены"; }
    const totalBatches = Math.ceil(pending.length / 20);
    for (let offset = 0; offset < pending.length; offset += 20) {
      if (batchState.stopRequested) throw new Error("Остановка запрошена пользователем.");
      // Страховка от повторной отправки: перед пачкой заново читаем статусы (их мог обновить другой запуск).
      const batch = await batchDropAlreadySent(pending.slice(offset, offset + 20));
      if (!batch.length) {
        batchLog(`${prefix}: пачка ${Math.floor(offset / 20) + 1} уже отправлена, пропуск.`);
        continue;
      }
      const batchNo = Math.floor(offset / 20) + 1;
      const queuePercent = Math.round(((bookIndex - 1 + (batchNo - 1) / totalBatches) / totalBooks) * 100);
      $("batchProgress").value = queuePercent;
      $("batchProgressPercent").textContent = `${queuePercent}%`;
      $("batchProgressText").textContent = `Книга ${bookIndex}/${totalBooks}; пачка ${batchNo}/${totalBatches}; MD ${Math.min(offset + batch.length, pending.length)}/${pending.length}`;
      batchSetStatus(`${prefix}: пачка ${batchNo}/${totalBatches}, отправка ${batch[0].file.name} — ${batch[batch.length-1].file.name}…`);
      const result = await uploadToRulate(book.id, batch, `queue-${batchState.runId}-${book.id}`);
      const details = "Форма RuLate отправлена. Фактическое сохранение сервером не подтверждено.";
      for (const item of batch) await saveFileState(item, "submitted", details);
      await addHistory({date:new Date().toISOString(), bookId:book.id, files:batch.map(item=>item.relativePath), result:"submitted", details});
      batchLog(`${prefix}: пачка ${batchNo}/${totalBatches}, отправлено MD: ${batch.map(x=>x.file.name).join(", ")}. ${result}`);
      if (offset + 20 < pending.length) {
        batchSetStatus(`${prefix}: пауза 5 секунд между пачками…`);
        await new Promise(resolve=>setTimeout(resolve,5000));
      }
    }
    batchLog(`${prefix}: публикация завершена; отправлено ${pending.length} MD, пропущено ранее отправленных: ${skipped}.`);
  }
  return "Готово";
}

// Флаг ставится сразу при клике, ещё до окна подтверждения и проверки входа:
// иначе повторный клик за эти секунды запускал вторую очередь и каждая глава уходила дважды.
async function batchStart() {
  if (batchState.busy || batchStarting) return;
  batchStarting = true;
  batchUpdateButtons();
  try {
    await batchStartRun();
  } finally {
    batchStarting = false;
    batchUpdateButtons();
  }
}

async function batchStartRun() {
  const jobs = batchState.books.filter(book => book.selected);
  if (!jobs.length) return;
  const preview = jobs.slice(0, 15).map(book => `• ${book.title} → ID ${book.id || "НЕ УКАЗАН"}`).join("\n");
  const more = jobs.length > 15 ? `\n… и ещё ${jobs.length - 15}` : "";
  if (!confirm(`Запустить отмеченные операции для ${jobs.length} выбранных книг?\nПроверь ID: главы уйдут именно в эти книги.\n\n${preview}${more}`)) return;

  if (jobs.some(book => book.doPublish)) {
    batchSetStatus("Проверяю вход в RuLate…");
    if (!(await ensureLoggedIn())) { batchSetStatus("Запуск отменён."); return; }
  }

  batchState.busy = true;
  batchState.runId = Date.now();
  batchState.stopRequested = false;
  const summary = { done: 0, failed: 0, stopped: false };
  $("batchProgress").value = 0;
  $("batchProgressPercent").textContent = "0%";
  $("batchProgressText").textContent = `Общий прогресс: 0 из ${jobs.length}`;
  $("batchCurrentResult").textContent = "";
  batchUpdateButtons();
  $("batchChooseFolder").disabled = true;
  $("batchScanFolder").disabled = true;

  try {
    for (let i = 0; i < jobs.length; i++) {
      if (batchState.stopRequested) { summary.stopped = true; break; }
      const book = jobs[i];
      book.status = "Выполняется";
      $("batchCurrentBook").textContent = `${book.title} · ID ${book.id || "не указан"}`;
      $("batchCurrentOperation").textContent = [book.doEpubSplit && "EPUB Splitter", book.doMd && "EPUB → MD", book.doPublish && "Публикация"].filter(Boolean).join(" → ") || "Нет отмеченных операций";
      batchRender();
      await batchPersist();
      batchLog(`Начата обработка книги ${book.title} (ID ${book.id || "—"}).`);
      try {
        book.status = await batchRunBook(book, i + 1, jobs.length);
        summary.done++;
        $("batchCurrentResult").textContent = "Результат: успешно завершено.";
        batchLog(`Книга ${book.title}: обработка завершена.`);
      } catch (error) {
        if (batchState.stopRequested) {
          summary.stopped = true;
          book.status = "Остановлено после текущей пачки";
          $("batchCurrentResult").textContent = "Очередь остановлена пользователем.";
          batchLog(`Книга ${book.title}: очередь остановлена после текущей пачки.`);
        } else {
          book.status = `Ошибка: ${error.message}`;
          summary.failed++;
          $("batchCurrentResult").textContent = `Ошибка: ${error.message}`;
          batchLog(`Книга ${book.title}: ОШИБКА — ${error.message}`);
        }
      }
      const percent = Math.round(((i + 1) / jobs.length) * 100);
      $("batchProgress").value = percent;
      $("batchProgressPercent").textContent = `${percent}%`;
      $("batchProgressText").textContent = `Общий прогресс: ${i + 1} из ${jobs.length}`;
      await batchPersist();
      batchRender();
      if (i < jobs.length - 1 && !batchState.stopRequested && !summary.stopped) {
        batchSetStatus(`Пауза 8 секунд перед следующей книгой…`);
        await new Promise(resolve => setTimeout(resolve, 8000));
      }
    }
  } finally {
    batchState.busy = false;
    $("batchChooseFolder").disabled = false;
    $("batchScanFolder").disabled = !batchState.directory;
    batchUpdateButtons();
    const text = `Завершено: ${summary.done}; ошибок: ${summary.failed}; ${summary.stopped ? "остановлено пользователем" : "очередь обработана"}.`;
    $("batchSummary").textContent = text;
    batchSetStatus(text, summary.failed > 0);
    batchLog(text);
    await batchPersist();
  }
}

async function batchRestore() {
  try {
    batchState.directory = await dbGet("batchDirectory") || null;
    const saved = await dbGet("batchQueue");
    if (Array.isArray(saved)) batchState.books = saved.map(({ doSplit, do200, ...book }) => ({ doEpubSplit: false, ...book }));
    const log = await dbGet("batchLog");
    if (log) $("batchLog").textContent = log;
    if (batchState.directory) {
      $("batchFolderName").textContent = `Сохранённая папка: ${batchState.directory.name}`;
      $("batchScanFolder").disabled = false;
    }
    batchRender();
  } catch (error) {
    batchSetStatus(`Не удалось восстановить очередь: ${error.message}`, true);
  }
}

if ($("batchChooseFolder")) {
  $("batchChooseFolder").addEventListener("click", batchChooseFolder);
  $("batchScanFolder").addEventListener("click", batchScanFolder);
  $("batchAddManual").addEventListener("click", batchAddManual);
  $("batchManualSubmit").addEventListener("click", batchManualSubmit);
  $("batchManualCancel").addEventListener("click", () => $("batchManualDialog").close());
  ["batchManualId", "batchManualTitle"].forEach(id => $(id).addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); batchManualSubmit(); }
  }));
  $("batchSelectAll").addEventListener("click", () => {
    batchState.books.forEach(book => { book.selected = true; });
    batchPersist(); batchRender();
  });
  $("batchDeselectAll").addEventListener("click", () => {
    batchState.books.forEach(book => { book.selected = false; });
    batchPersist(); batchRender();
  });
  $("batchRemoveSelected").addEventListener("click", () => {
    if (batchState.busy) return;
    batchState.books = batchState.books.filter(book => !book.selected);
    batchPersist(); batchRender();
  });
  $("batchResetStates").addEventListener("click", async () => {
    const ids = new Set(batchState.books.filter(book => book.selected && book.id).map(book => book.id));
    if (!ids.size) { batchSetStatus("Выбери книги с указанным ID.", true); return; }
    if (!confirm(`Сбросить статусы отправки для книг: ${[...ids].join(", ")}? При следующем запуске их файлы будут отправлены снова (возможны дубли глав).`)) return;
    const states = await getFileStates();
    let removed = 0;
    for (const key of Object.keys(states)) {
      if (ids.has(states[key]?.bookId)) { delete states[key]; removed++; }
    }
    await dbSet("fileStates", states);
    batchLog(`Сброшены статусы отправки (${removed} записей) для книг: ${[...ids].join(", ")}.`);
    batchSetStatus(`Статусы сброшены: ${removed}.`);
  });
  $("batchStart").addEventListener("click", batchStart);
  $("batchStop").addEventListener("click", () => {
    batchState.stopRequested = true;
    batchSetStatus("Остановка запрошена. Текущая пачка MD будет завершена.");
  });
  batchRestore();
}
