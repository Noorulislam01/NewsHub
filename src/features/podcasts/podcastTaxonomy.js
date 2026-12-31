// YouTube-only podcast discovery taxonomy.
//
// This module is the single source of truth for the podcast categories, the
// YouTube search queries each category runs, and the keyword rules used to
// classify a discovered video. It is plain ESM with no browser or Node APIs so
// it can be imported by both the serverless functions (api/*.mjs) and the React
// UI (src/features/podcasts/PodcastsPage.jsx). Keeping one copy prevents the
// "filters say one thing, discovery searches another" drift the old Podcasts
// page suffered from.

export const PODCAST_CATEGORIES = [
  {
    id: 'ai-generative-ai',
    label: 'AI & Generative AI',
    queries: [
      'Artificial Intelligence Podcast episode',
      'Generative AI podcast interview',
      'AI expert interview podcast'
    ],
    keywords: [
      /\bartificial intelligence\b/i, /\bgenerative ai\b/i, /\bgenai\b/i, /\bai\b/i,
      /\bopenai\b/i, /\banthropic\b/i, /\bdeepmind\b/i, /\bmistral\b/i, /\bchatgpt\b/i,
      /\bgemini\b/i, /\bclaude\b/i, /\bmidjourney\b/i, /\bdiffusion model/i
    ]
  },
  {
    id: 'machine-learning',
    label: 'Machine Learning',
    queries: [
      'Machine Learning Podcast episode',
      'Machine Learning research interview podcast'
    ],
    keywords: [
      /\bmachine learning\b/i, /\bml\b/i, /\bsupervised learning\b/i, /\bneural network/i,
      /\btraining data\b/i, /\bmodel training\b/i, /\bgradient descent\b/i, /\bmlops\b/i
    ]
  },
  {
    id: 'llms',
    label: 'LLMs',
    queries: [
      'LLM research interview podcast',
      'Large Language Models podcast episode',
      'LLM podcast interview'
    ],
    keywords: [
      /\bllms?\b/i, /\blarge language model/i, /\bfoundation model/i, /\btransformer/i,
      /\bcontext window\b/i, /\bpretraining\b/i, /\bfine[- ]tun/i, /\brag\b/i,
      /\bprompt engineering\b/i, /\btokeniz/i
    ]
  },
  {
    id: 'ai-agents',
    label: 'AI Agents',
    queries: [
      'AI Agents podcast interview',
      'AI agent podcast episode',
      'Autonomous Agents interview podcast'
    ],
    keywords: [
      /\bagents?\b/i, /\bagentic\b/i, /\bautonomous agent/i, /\bmulti[- ]agent\b/i,
      /\btool use\b/i, /\bfunction calling\b/i, /\bmcp\b/i, /\bmodel context protocol\b/i
    ]
  },
  {
    id: 'computer-science',
    label: 'Computer Science',
    queries: [
      'Computer Science Podcast episode',
      'Computer Science research interview podcast'
    ],
    keywords: [
      /\bcomputer science\b/i, /\balgorithms?\b/i, /\bdata structures?\b/i, /\bcomplexity\b/i,
      /\boperating system/i, /\bcompilers?\b/i, /\bdistributed systems?\b/i, /\bcs theory\b/i
    ]
  },
  {
    id: 'software-development',
    label: 'Software Development',
    queries: [
      'Software Engineering interview podcast',
      'Programming Podcast episode',
      'Software Engineering Podcast interview'
    ],
    keywords: [
      /\bsoftware engineering\b/i, /\bprogramming\b/i, /\bdeveloper\b/i, /\bcoding\b/i,
      /\bcodebase\b/i, /\brefactor/i, /\btypescript|javascript|python|rust|golang|java\b/i,
      /\bengineering culture\b/i, /\bdebugging\b/i, /\bdevops\b/i
    ]
  },
  {
    id: 'data-science',
    label: 'Data Science',
    queries: [
      'Data Science Podcast episode',
      'Data Science interview podcast'
    ],
    keywords: [
      /\bdata science\b/i, /\bdata scientist\b/i, /\bstatistics?\b/i, /\bdata engineering\b/i,
      /\banalytics\b/i, /\bdata pipeline\b/i, /\bdata visualization\b/i
    ]
  },
  {
    id: 'robotics',
    label: 'Robotics',
    queries: [
      'Robotics Podcast episode',
      'Robotics research interview podcast',
      'Embodied AI robotics podcast interview'
    ],
    keywords: [
      /\brobotics?\b/i, /\brobots?\b/i, /\bembodied ai\b/i, /\bhumanoid\b/i,
      /\bmanipulation\b/i, /\bautonomous driving\b/i, /\bdrone/i
    ]
  },
  {
    id: 'research-innovation',
    label: 'Research & Innovation',
    queries: [
      'Deep Learning research interview podcast',
      'AI research interview podcast',
      'Technology innovation podcast interview'
    ],
    keywords: [
      /\bresearch\b/i, /\bpaper\b/i, /\bdeep learning\b/i, /\bbreakthrough\b/i,
      /\binnovation\b/i, /\bnature\b/i, /\bscience\b/i, /\bstate of the art\b/i, /\bsota\b/i,
      /\bresearcher\b/i, /\bphd\b/i
    ]
  },
  {
    id: 'ai-safety',
    label: 'AI Safety',
    queries: ['AI safety podcast interview', 'AI alignment research podcast'],
    keywords: [/\bai safety\b/i, /\bai alignment\b/i, /\balignment research\b/i, /\bconstitutional ai\b/i, /\binterpretability\b/i, /\bmodel eval(?:uation)?s?\b/i]
  },
  {
    id: 'agi',
    label: 'AGI',
    queries: ['AGI podcast interview', 'artificial general intelligence podcast conversation'],
    keywords: [/\bagi\b/i, /\bartificial general intelligence\b/i, /\bfrontier intelligence\b/i, /\bgeneral-purpose intelligence\b/i]
  },
  {
    id: 'quantum-computing',
    label: 'Quantum Computing',
    queries: ['quantum computing podcast interview', 'quantum research podcast conversation'],
    keywords: [/\bquantum comput(?:ing|er)s?\b/i, /\bquantum chip/i, /\bqubit/i, /\bquantum algorithm/i]
  },
  {
    id: 'climate-change',
    label: 'Climate Change',
    queries: ['climate change podcast interview', 'climate science podcast conversation'],
    keywords: [/\bclimate change\b/i, /\bclimate crisis\b/i, /\bglobal warming\b/i, /\bcarbon emissions\b/i, /\bdecarboni[sz]/i]
  },
  {
    id: 'space-exploration',
    label: 'Space Exploration',
    queries: ['space exploration podcast interview', 'astronomy space science podcast conversation'],
    keywords: [/\bspace exploration\b/i, /\bspaceflight\b/i, /\bspace mission/i, /\bastronaut/i, /\brocket launch/i, /\bplanetary science\b/i]
  },
  {
    id: 'cancer-research',
    label: 'Cancer Research',
    queries: ['cancer research podcast interview', 'oncology research podcast conversation'],
    keywords: [/\bcancer research\b/i, /\boncology\b/i, /\btumou?r research\b/i, /\bcancer therap/i, /\bimmunotherap/i]
  },
  {
    id: 'cement-manufacturing',
    label: 'Cement & Manufacturing',
    queries: ['cement manufacturing CEO podcast interview', 'green cement industry podcast'],
    keywords: [/\bcement\b/i, /\bconcrete\b/i, /\bmanufactur(?:ing|er)s?\b/i, /\bindustrial production\b/i, /\bgreen steel\b/i, /\bbuilding materials\b/i]
  },
  {
    id: 'technology-interviews',
    label: 'Technology Interviews',
    queries: [
      'Technology expert interview podcast',
      'Tech CEO interview podcast',
      'Technology podcast interview episode'
    ],
    keywords: [
      /\btechnology\b/i, /\btech\b/i, /\bsoftware\b/i, /\bstartup\b/i,
      /\bcomputing\b/i, /\bcomputer science\b/i, /\bsemiconductor\b/i
    ]
  }
];

export const PODCAST_CATEGORY_IDS = PODCAST_CATEGORIES.map(category => category.id);
export const PODCAST_TOPICS = PODCAST_CATEGORIES;
export const PODCAST_TOPIC_IDS = PODCAST_CATEGORY_IDS;

export const PODCAST_INDUSTRIES = [
  { id: 'technology', label: 'Technology', queries: ['technology podcast interview', 'AI technology leaders podcast'] },
  { id: 'science', label: 'Science', queries: ['science podcast interview researchers', 'scientists research podcast conversation'] },
  { id: 'healthcare', label: 'Healthcare', queries: ['healthcare medicine podcast interview', 'medical research health podcast'] },
  { id: 'agriculture', label: 'Agriculture', queries: ['agriculture farming podcast interview', 'agritech agriculture leaders podcast'] },
  { id: 'business-industry', label: 'Business & Industry', queries: ['business industry CEO podcast interview', 'manufacturing industrial leaders podcast'] },
  { id: 'finance', label: 'Finance', queries: ['finance investing podcast interview', 'fintech economics leaders podcast'] },
  { id: 'education', label: 'Education', queries: ['education learning podcast interview', 'education leaders university podcast'] }
];
export const PODCAST_INDUSTRY_IDS = PODCAST_INDUSTRIES.map(industry => industry.id);
export const PODCAST_DISCOVERY_IDS = [...PODCAST_INDUSTRY_IDS, ...PODCAST_CATEGORY_IDS];

export const PODCAST_DATE_RANGES = [
  { id: '24h', label: 'Last 24 Hours', hours: 24 },
  { id: '7d', label: 'Last 7 Days', hours: 24 * 7 },
  { id: '30d', label: 'Last 30 Days', hours: 24 * 30 }
];
export const PODCAST_DATE_RANGE_IDS = PODCAST_DATE_RANGES.map(range => range.id);

const CATEGORY_BY_ID = new Map(PODCAST_CATEGORIES.map(category => [category.id, category]));

export function podcastCategoryLabel(id) {
  return CATEGORY_BY_ID.get(id)?.label || 'Technology';
}

// Keep the catalogue focused on conversational long-form shows. Duration alone
// also matches university lectures and classes, so require a podcast/interview
// format signal and reject clear instructional formats before anything is saved.
export function isPodcastOrInterview(item) {
  const title = String(item?.title || '');
  const description = String(item?.description || '');
  const channel = String(item?.channel || '');
  const fullText = `${title} ${description} ${channel}`;
  if (/\b(lecture|lectures|lesson|lessons|course|coursework|tutorial|classroom|class session|exam prep|syllabus|semester)\b/i.test(title)) return false;
  if (/\b(lecture series|university lecture|class recording|course lecture|exam preparation)\b/i.test(fullText)) return false;
  return /\b(podcast|podcasts|interview|interviews|conversation|conversations|fireside chat|roundtable|round table)\b/i.test(`${title} ${channel}`)
    || /\b(podcast episode|podcast conversation|interview with|conversation with|hosted by|listen to our podcast)\b/i.test(description);
}

// Classifies a discovered video from its title, description and channel name.
// `fallbackId` is the category whose search query found the video; it is used
// only when no keyword matches, so provenance still gives a sensible bucket
// instead of an "unclassified" pile.
export function classifyPodcastVideo(text, fallbackId = '') {
  const value = String(text || '');
  const scores = PODCAST_CATEGORIES.map(category => {
    const score = category.keywords.reduce((total, pattern) => total + (pattern.test(value) ? 1 : 0), 0);
    return { id: category.id, score };
  });
  const matched = scores.filter(entry => entry.score > 0).sort((a, b) => b.score - a.score);
  const primary = matched[0]?.id || (CATEGORY_BY_ID.has(fallbackId) ? fallbackId : 'technology-interviews');
  const categories = matched.slice(0, 3).map(entry => entry.id);
  if (!categories.includes(primary)) categories.unshift(primary);
  return { category: primary, categories: [...new Set(categories)] };
}

const INDUSTRY_RULES = {
  technology: /\b(technology|tech|artificial intelligence|\bai\b|software|computing|robotics|machine learning|internet|semiconductor|cybersecurity|data science|digital product)\b/i,
  science: /\b(science|scientific|physics|chemistry|biology|astronomy|scientist|laboratory|scientific research)\b/i,
  healthcare: /\b(healthcare|health care|medicine|medical|clinical|hospital|doctor|nursing|public health|biotech|pharma(?:ceutical)?|oncology|cancer research)\b/i,
  agriculture: /\b(agriculture|agricultural|farming|farmer|agr[i]?tech|crop|livestock|soil|food production|precision agriculture)\b/i,
  'business-industry': /\b(business|industry|industrial|manufacturing|factory|cement|concrete|supply chain|construction|energy sector|retail|consumer goods|green steel)\b/i,
  finance: /\b(finance|financial|investing|investment|venture capital|\bvc\b|markets?|banking|economics?|fintech|private equity|asset management|cryptocurrency)\b/i,
  education: /\b(education|educational|learning|teaching|teacher|university|school|curriculum|higher education|edtech)\b/i
};

const KNOWN_PODCAST_PEOPLE = [
  'Dario Amodei', 'Sam Altman', 'Demis Hassabis', 'Jensen Huang', 'Lex Fridman',
  'Andrew Ng', 'Geoffrey Hinton', 'Yoshua Bengio', 'Fei-Fei Li', 'Yann LeCun',
  'Mira Murati', 'Ilya Sutskever', 'Andrej Karpathy', 'Satya Nadella', 'Mark Zuckerberg',
  'Bill Gates', 'Elon Musk', 'Lisa Su', 'Mustafa Suleyman', 'Greg Brockman',
  'John Jumper', 'Richard Sutton', 'Timnit Gebru', 'Joy Buolamwini', 'Margaret Mitchell',
  'Geoffrey Everest Hinton', 'David Silver', 'Noam Brown', 'Dwarkesh Patel', 'Dwarkesh'
];

function titleCasePerson(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').split(' ').map(word => {
    if (/^[A-Z0-9]{2,}$/.test(word)) return word;
    return word[0] ? word[0].toLocaleUpperCase() + word.slice(1) : word;
  }).join(' ');
}

export function extractPodcastPeople(item = {}) {
  const title = String(item?.title || '');
  const description = String(item?.description || '').slice(0, 6000);
  const channel = String(item?.channel || '');
  const text = `${title}\n${description}\n${channel}`;
  const found = new Map();
  for (const name of KNOWN_PODCAST_PEOPLE) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(text)) found.set(name.toLocaleLowerCase(), name);
  }

  const candidatePatterns = [
    /\b(?:interview(?:ed)? with|conversation with|podcast with|featuring|guest(?:s)?\s*[:\-]|host(?:ed by)?\s*[:\-])\s*([\p{Lu}][\p{L}'’.-]+(?:\s+(?:[\p{Lu}][\p{L}'’.-]+|de|van|von|da|del)){1,4})/giu,
    /^([\p{Lu}][\p{L}'’.-]+(?:\s+[\p{Lu}][\p{L}'’.-]+){1,3})\s+(?:on|discusses|talks about|explains|interview|joins)\b/gmu
  ];
  for (const pattern of candidatePatterns) {
    for (const match of text.matchAll(pattern)) {
      const person = titleCasePerson(match[1]);
      if (person.length <= 55 && !/\b(the podcast|our show|this episode|artificial intelligence|machine learning)\b/i.test(person)) {
        found.set(person.toLocaleLowerCase(), person);
      }
    }
  }
  return [...found.values()].slice(0, 8);
}

export function classifyPodcastDimensions(item = {}, fallbackId = '') {
  const title = typeof item === 'string' ? item : String(item?.title || '');
  const description = typeof item === 'string' ? '' : String(item?.description || '');
  const channel = typeof item === 'string' ? '' : String(item?.channel || '');
  const transcript = typeof item === 'string' ? '' : String(item?.transcript || '');
  const text = `${title}\n${description}\n${channel}\n${transcript}`;
  const industryIds = Object.entries(INDUSTRY_RULES)
    .filter(([, pattern]) => pattern.test(text))
    .map(([id]) => id);
  if (PODCAST_INDUSTRY_IDS.includes(fallbackId) && !industryIds.includes(fallbackId)) industryIds.unshift(fallbackId);
  const topicIds = PODCAST_CATEGORIES
    .filter(topic => topic.keywords.some(pattern => pattern.test(text)))
    .map(topic => topic.id);
  const people = extractPodcastPeople({ title, description, channel });
  return { industryIds: [...new Set(industryIds)], topicIds: [...new Set(topicIds)], people };
}

// ISO-8601 duration (e.g. "PT1H4M12S") from videos.list contentDetails.duration
// converted to whole seconds. Returns 0 when the value is absent or malformed so
// callers can render "Duration unavailable" rather than a fabricated number.
export function parseIsoDuration(value) {
  const match = String(value || '').match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!match) return 0;
  const [, days, hours, minutes, seconds] = match;
  return (Number(days) || 0) * 86400 + (Number(hours) || 0) * 3600 + (Number(minutes) || 0) * 60 + (Number(seconds) || 0);
}

// A long-form episode starts at roughly 20 minutes. Shorts and clips are not
// podcasts, so the search is restricted to long videos and results are filtered
// again after enrichment when their real duration is known.
export const PODCAST_MIN_DURATION_SECONDS = 20 * 60;
