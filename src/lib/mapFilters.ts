/**
 * Norby's activity taxonomy.
 *
 * This is deliberately universal: a neighbourhood app is used for coffee,
 * food, films, study sessions and pick-up games, not for one conference's
 * developer tracks. Every surface (map filters, hotspot composer, assistant)
 * reads from this single list so labels and search keywords never drift.
 */
export interface ActivityCategory {
  key: string;
  label: string;
  emoji: string;
  prompt: string;
}

export const ACTIVITY_CATEGORIES: ActivityCategory[] = [
  { key: "coffee", label: "Coffee", emoji: "☕", prompt: "Coffee nearby?" },
  { key: "food", label: "Food", emoji: "🍜", prompt: "Grabbing food — join?" },
  { key: "drinks", label: "Drinks", emoji: "🍻", prompt: "Drinks tonight" },
  { key: "movie", label: "Movies", emoji: "🎬", prompt: "Movie buddy wanted" },
  { key: "study", label: "Study", emoji: "📚", prompt: "Study session" },
  { key: "games", label: "Games", emoji: "🎮", prompt: "Games night" },
  { key: "music", label: "Music", emoji: "🎵", prompt: "Live music or a jam" },
  { key: "sports", label: "Sports", emoji: "🏃", prompt: "Pickup game or run" },
  { key: "walk", label: "Walk", emoji: "🌅", prompt: "Walk and explore" },
  { key: "dating", label: "Dating", emoji: "💕", prompt: "Coffee date" },
  { key: "chill", label: "Chill", emoji: "🌙", prompt: "Hanging out" },
  { key: "other", label: "Something else", emoji: "✨", prompt: "Something else" },
];

export interface MapFilter {
  label: string;
  key: string;
}

export const MAP_FILTERS: MapFilter[] = [
  { label: "All", key: "all" },
  ...ACTIVITY_CATEGORIES.map((category) => ({
    label: `${category.label} ${category.emoji}`,
    key: category.key,
  })),
];

/** Keywords used to match free-text hotspot titles, bios and tags to a filter. */
export const MAP_FILTER_KEYWORDS: Record<string, string[]> = {
  coffee: [
    "coffee",
    "chai",
    "tea",
    "latte",
    "matcha",
    "boba",
    "cafe",
    "café",
    "espresso",
    "brunch",
    "bakery",
    "☕",
    "🍵",
    "🧋",
  ],
  food: [
    "food",
    "eat",
    "eats",
    "lunch",
    "dinner",
    "breakfast",
    "ramen",
    "pizza",
    "burger",
    "biryani",
    "sushi",
    "tacos",
    "thali",
    "street food",
    "restaurant",
    "cook",
    "cooking",
    "🍜",
    "🍕",
    "🍔",
    "🍣",
    "🌮",
  ],
  drinks: [
    "drink",
    "drinks",
    "beer",
    "bar",
    "pub",
    "cocktail",
    "wine",
    "brewery",
    "night out",
    "🍻",
    "🍺",
    "🍷",
    "🥂",
  ],
  movie: [
    "movie",
    "movies",
    "film",
    "cinema",
    "screening",
    "netflix",
    "series",
    "binge",
    "anime",
    "popcorn",
    "bollywood",
    "horror",
    "comedy",
    "thriller",
    "🎬",
    "🍿",
  ],
  study: [
    "study",
    "studying",
    "exam",
    "homework",
    "assignment",
    "library",
    "notes",
    "revision",
    "learn",
    "class",
    "tuition",
    "📚",
    "📝",
    "🎒",
  ],
  games: [
    "game",
    "games",
    "gaming",
    "chess",
    "board game",
    "board games",
    "cards",
    "ludo",
    "carrom",
    "esports",
    "valorant",
    "minecraft",
    "fifa",
    "playstation",
    "xbox",
    "dice",
    "🎮",
    "🎲",
    "♟️",
  ],
  music: [
    "music",
    "guitar",
    "jam",
    "sing",
    "singing",
    "karaoke",
    "concert",
    "gig",
    "piano",
    "drums",
    "vinyl",
    "lofi",
    "playlist",
    "🎵",
    "🎸",
    "🎤",
    "🎧",
  ],
  sports: [
    "sport",
    "sports",
    "gym",
    "workout",
    "run",
    "running",
    "jog",
    "cycle",
    "cycling",
    "swim",
    "football",
    "cricket",
    "basketball",
    "badminton",
    "tennis",
    "yoga",
    "gym buddy",
    "🏋️",
    "🚴",
    "🏃",
    "⚽",
    "🏏",
    "🧘",
  ],
  walk: [
    "walk",
    "walking",
    "stroll",
    "hike",
    "trek",
    "explore",
    "sightseeing",
    "sunset",
    "park",
    "beach",
    "city walk",
    "🌅",
    "🌿",
    "🥾",
  ],
  dating: [
    "date",
    "dating",
    "romantic",
    "romance",
    "crush",
    "first date",
    "coffee date",
    "dinner date",
    "💕",
    "💘",
    "🌹",
  ],
  chill: [
    "chill",
    "hang",
    "hangout",
    "hang out",
    "vibe",
    "relax",
    "rooftop",
    "terrace",
    "smoke",
    "late night",
    "midnight",
    "🌙",
    "✨",
  ],
  other: ["other", "anything", "surprise", "✨"],
};

export const HOTSPOT_CATEGORIES = ACTIVITY_CATEGORIES.map((category) => ({
  key: category.key,
  label: category.label,
  prompt: category.prompt,
}));

function matchesWord(text: string, keyword: string): boolean {
  const isAlphaNum = /^[a-zA-Z0-9]+$/.test(keyword);
  if (isAlphaNum) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`, "i").test(text);
  }
  return text.includes(keyword);
}

export function matchesMapFilterText(text: string, key: string): boolean {
  if (key === "all") return true;
  const keywords = MAP_FILTER_KEYWORDS[key];
  if (!keywords) return true;
  const normalizedText = text.toLowerCase();
  return keywords.some((keyword) => matchesWord(normalizedText, keyword));
}
