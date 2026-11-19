/* self-artifact: artifact icon word -> emoji, plus the letter-tile fallback.
 * Shared with the server: src/web/pages.js parses the JSON between the icons:begin/end
 * markers, so keep that part strict JSON (double quotes, no trailing comma, no comments).
 * Keep tintIndex() and initialOf() in sync with their copies in pages.js. */
(function () {
  'use strict';

  const ICONS = /* icons:begin */{
    "ai": "🤖", "alert": "🚨", "analytics": "📈", "animal": "🐾", "api": "🔌", "app": "📱",
    "art": "🎨", "atom": "⚛️", "audio": "🔊", "baby": "👶", "bank": "🏦", "beach": "🏖️",
    "bell": "🔔", "bike": "🚲", "biology": "🧬", "bird": "🐦", "birthday": "🎂", "board": "🗂️",
    "bolt": "⚡", "book": "📖", "books": "📚", "box": "📦", "brain": "🧠", "budget": "💰",
    "bug": "🐛", "building": "🏢", "bus": "🚌", "business": "💼", "cake": "🎂", "calculator": "🧮",
    "calendar": "📅", "camera": "📷", "camp": "🏕️", "car": "🚗", "cards": "🃏", "cart": "🛒",
    "cat": "🐈", "chart": "📊", "chat": "💬", "check": "✅", "checklist": "✅", "chemistry": "⚗️",
    "chess": "♟️", "city": "🏙️", "climate": "🌡️", "clock": "🕒", "cloud": "☁️", "code": "💻",
    "coffee": "☕", "coin": "🪙", "color": "🎨", "compare": "⚖️", "compass": "🧭", "computer": "🖥️",
    "contacts": "📇", "contract": "📜", "cookie": "🍪", "course": "🎓", "crypto": "🪙", "dashboard": "📈",
    "data": "🗄️", "database": "🗄️", "delivery": "🚚", "design": "🎨", "diagram": "📐", "dice": "🎲",
    "dna": "🧬", "doc": "📄", "docs": "📄", "document": "📄", "dog": "🐕", "earth": "🌍",
    "edit": "✏️", "education": "🎓", "email": "📧", "energy": "⚡", "event": "🎟️", "eye": "👁️",
    "factory": "🏭", "family": "👪", "faq": "❓", "farm": "🚜", "file": "📁", "film": "🎬",
    "finance": "💵", "fire": "🔥", "fish": "🐟", "fitness": "🏋️", "flag": "🚩", "flight": "✈️",
    "flow": "🔀", "flower": "🌸", "folder": "📁", "font": "🔤", "food": "🍽️", "football": "🏈",
    "form": "📝", "game": "🎮", "garden": "🌻", "gift": "🎁", "git": "🔀", "globe": "🌐",
    "golf": "⛳", "graph": "📈", "guide": "🧭", "health": "🩺", "heart": "❤️", "help": "❔",
    "history": "📜", "home": "🏠", "hospital": "🏥", "hotel": "🏨", "idea": "💡", "image": "🖼️",
    "info": "ℹ️", "invite": "💌", "invoice": "🧾", "job": "💼", "kanban": "🗂️", "key": "🔑",
    "keyboard": "⌨️", "lab": "🧪", "language": "🗣️", "laptop": "💻", "law": "⚖️", "layout": "📐",
    "leaf": "🍃", "learn": "🎓", "lesson": "🎓", "letter": "✉️", "link": "🔗", "list": "📋",
    "location": "📍", "lock": "🔒", "love": "❤️", "magic": "✨", "mail": "✉️", "map": "🗺️",
    "math": "🧮", "medical": "🩺", "microscope": "🔬", "mobile": "📱", "money": "💰", "moon": "🌙",
    "mountain": "⛰️", "movie": "🎬", "music": "🎵", "nature": "🌿", "network": "🕸️", "news": "📰",
    "note": "🗒️", "notes": "🗒️", "ocean": "🌊", "office": "🏢", "package": "📦", "palette": "🎨",
    "party": "🎉", "password": "🔑", "people": "👥", "pet": "🐾", "phone": "📱", "photo": "📷",
    "physics": "⚛️", "pill": "💊", "pin": "📌", "pizza": "🍕", "plan": "🗓️", "planet": "🪐",
    "plant": "🌱", "plugin": "🔌", "podcast": "🎙️", "poem": "✒️", "poll": "🗳️", "presentation": "📽️",
    "printer": "🖨️", "privacy": "🔒", "profile": "👤", "project": "🗂️", "prototype": "🧪", "puzzle": "🧩",
    "question": "❓", "quiz": "❓", "rain": "🌧️", "receipt": "🧾", "recipe": "🍳", "recycle": "♻️",
    "report": "📑", "resume": "📄", "robot": "🤖", "rocket": "🚀", "run": "🏃", "schedule": "🗓️",
    "school": "🏫", "science": "🔬", "search": "🔍", "security": "🛡️", "server": "🖥️", "settings": "⚙️",
    "shield": "🛡️", "ship": "🚢", "shipping": "🚚", "shop": "🛍️", "sleep": "😴", "slides": "📽️",
    "smile": "🙂", "snow": "❄️", "soccer": "⚽", "space": "🪐", "sparkle": "✨", "sport": "⚽",
    "sports": "⚽", "spreadsheet": "🗂️", "star": "⭐", "stats": "📊", "store": "🏪", "story": "📚",
    "sun": "☀️", "survey": "🗳️", "table": "🗂️", "task": "✅", "tasks": "✅", "team": "👥",
    "telescope": "🔭", "temperature": "🌡️", "tennis": "🎾", "terminal": "⌨️", "test": "🧪", "ticket": "🎟️",
    "time": "⏰", "timeline": "🗓️", "timer": "⏱️", "todo": "✅", "tool": "🔧", "tools": "🛠️",
    "train": "🚆", "translate": "🗣️", "travel": "✈️", "tree": "🌳", "trip": "🧳", "trophy": "🏆",
    "tutorial": "🎓", "tv": "📺", "user": "👤", "users": "👥", "video": "📹", "wallet": "👛",
    "warning": "⚠️", "water": "💧", "weather": "⛅", "web": "🌐", "website": "🌐", "wedding": "💍",
    "welcome": "👋", "wind": "💨", "work": "💼", "workflow": "🔀", "world": "🌍", "write": "✍️",
    "writing": "✍️"
  }/* icons:end */;

  const TINTS = 6;
  const SA = (window.SA = window.SA || {});

  SA.icons = ICONS;

  // Emoji for a known icon word, else '' (caller falls back to a letter tile).
  SA.iconEmoji = function (word) {
    const key = String(word == null ? '' : word).trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(ICONS, key) ? ICONS[key] : '';
  };

  // Stable tint (0..5) for letter tiles, seeded by the artifact id.
  SA.tintIndex = function (seed) {
    const s = String(seed == null ? '' : seed);
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h % TINTS;
  };

  // First letter or digit of the title, upper-cased; '?' when there is none.
  SA.initialOf = function (title) {
    const s = String(title == null ? '' : title).trim();
    const m = s.match(/[\p{L}\p{N}]/u);
    const ch = m ? m[0] : (Array.from(s)[0] || '?');
    return ch.toUpperCase();
  };
})();
