// Adds hashtags to every social post automatically. Instagram caps a post at
// 5 hashtags (Dec 2025), so the default budget is 5, spread across a mix:
//   2 local + 1 venue/vibe + 1 about the post (from the caption) + 1 national.
// The pools come from env vars so they can be refreshed without a code change:
//   SOCIAL_HASHTAGS_LOCAL, SOCIAL_HASHTAGS_VENUE, SOCIAL_HASHTAGS_NATIONAL
// (space- or comma-separated, e.g. "#wilmingtonnc #ilmnc"). If none are set,
// captions are posted exactly as written.
//   SOCIAL_HASHTAG_COUNT  total tags per post (default 5, max 5)

const MAX_TAGS = 5;

// Caption keyword -> a tag that fits what the post is about.
const TOPIC_TAGS = [
  // Most specific first: the first match wins the one "about the post" slot.
  [/happy hour/i, '#happyhour'],
  [/\b(football|nfl|game day|gameday|playoff|super bowl)\b/i, '#gameday'],
  [/\btrivia\b/i, '#triviatonight'],
  [/\bkaraoke\b/i, '#karaoke'],
  [/\b(live music|band|dj)\b/i, '#livemusic'],
  [/\b(christmas|holiday|santa|nye|new year)/i, '#holidayspirit'],
  [/\b(beer|draft|draught|ipa|lager)\b/i, '#craftbeer'],
  [/\b(shot|shots|liquor|whiskey|bourbon|vodka|tequila)\b/i, '#cocktails'],
  [/\b(specials?|deals?)\b|\$\d/i, '#drinkspecials'],
];

function parsePool(value) {
  return (value || '')
    .split(/[\s,]+/)
    .map((t) => t.trim().replace(/^#*/, ''))
    .filter((t) => /^[\p{L}\p{N}_]+$/u.test(t))
    .map((t) => `#${t}`);
}

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const key = (tag) => tag.toLowerCase();

// Returns the caption with hashtags appended. Tags already in the caption
// count toward the cap and are never repeated.
function withHashtags(caption, env = process.env) {
  const local = parsePool(env.SOCIAL_HASHTAGS_LOCAL);
  const venue = parsePool(env.SOCIAL_HASHTAGS_VENUE);
  const national = parsePool(env.SOCIAL_HASHTAGS_NATIONAL);
  if (!local.length && !venue.length && !national.length) return caption;

  const budget = Math.min(MAX_TAGS, Math.max(0, parseInt(env.SOCIAL_HASHTAG_COUNT, 10) || MAX_TAGS));
  const existing = (caption.match(/#[\p{L}\p{N}_]+/gu) || []).map(key);
  const used = new Set(existing);
  let room = budget - used.size;
  if (room <= 0) return caption;

  const picked = [];
  const take = (pool, n) => {
    for (const tag of shuffle(pool)) {
      if (n <= 0 || room <= 0) break;
      if (used.has(key(tag))) continue;
      used.add(key(tag));
      picked.push(tag);
      n--; room--;
    }
  };

  // Post-specific tag first (from the caption), then fill the mix.
  const topic = TOPIC_TAGS.filter(([re]) => re.test(caption)).map(([, tag]) => tag);
  // In order, not shuffled: the most specific match wins.
  const firstTopic = topic.find((t) => !used.has(key(t)));
  if (firstTopic && room > 0) { used.add(key(firstTopic)); picked.push(firstTopic); room--; }
  take(local, 2);
  take(venue, 1);
  take(national, 1);
  // Any room left (a pool was short or the topic tag was missing): local, then venue, then national.
  take(local, room);
  take(venue, room);
  take(national, room);

  return picked.length ? `${caption.trimEnd()}\n\n${picked.join(' ')}` : caption;
}

module.exports = { withHashtags, parsePool, MAX_TAGS };
