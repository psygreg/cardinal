// Deterministic humanization audits and guidance for agent output.
//
// Writing/voicing rules and phrase/structure scanning adapt
// https://github.com/theclaymethod/unslop (MIT). UI design signs, direction
// and pass order adapt https://github.com/heydamir/unslop by Damir Sokolovsky
// (CC BY 4.0). The media guide extends both to voicing, audio, video and
// compositing work. Audits report findings only; they never modify source text
// or project files, and every path fails open.

export const HUMANIZE_TOOL = "cardinal_humanize";
export const VOICE_PRESETS = ["crisp", "warm", "expert", "story"] as const;
export type VoicePreset = (typeof VOICE_PRESETS)[number];
export const DEFAULT_VOICE: VoicePreset = "crisp";
export const MAX_AUDIT_CHARS = 200_000;

const UI_CUES =
  /\b(?:ui|ux|front-?end|web\s*page|landing(?:\s+page)?|hero|dashboard|component|react|next\.?js|vue|svelte|tailwind|css|scss|sass|html|jsx|tsx|stylesheet|layout|button|modal|sidebar|dialog|drawer|chart|theme|palette|typography|design|redesign|polish(?:ing)?|unslop|responsive|mobile\s+view)\b|\.(?:html?|css|scss|jsx|tsx|vue|svelte)\b/i;
const WRITING_CUES =
  /\b(?:write|rewrite|draft|edit|humani[sz]e|unslop|prose|copy|wording|tone|voice|email|article|post|blog|essay|report|summary|document|documentation|readme|guide|proofread|grammar|clarify)\b/i;
const MEDIA_CUES =
  /\b(?:voice-?over|voicing|voiceover|narration|dubbing|tts|audio|sound\s*design|mix(?:ing)?|master(?:ing)?|loudness|podcast|video|footage|timeline|reel|compositing|composite|vfx|visual\s*effects|motion\s*graphics|video\s*graphics|post[- ]?production|colou?r\s*grad(?:e|ing)|keying|after\s*effects|premiere|davinci|final\s*cut|blender|ffmpeg|subtitles?|captions?|lower\s*third)\b|\.(?:mp3|wav|flac|aac|m4a|ogg|mp4|mov|mkv|webm|avi|mxf|aep|prproj|drp|blend|exr)\b/i;
const MEDIA_NOTE_ACTION =
  /\b(?:record|dub|narrat\w*|synthesi[sz]e|mix(?:ing)?|master(?:ing)?|render(?:ing)?|export(?:ing)?|encode|transcode|compositing|composite|keying|animat\w*|colou?r\s*grad\w*|edit(?:ing)?\s+(?:the\s+)?(?:video|audio|clip|footage|track|mix|reel|sequence|timeline)|cut\s+(?:the\s+)?(?:video|clip|footage|reel)|add\s+(?:captions?|subtitles?|music|voice|sfx|sound|transitions?|titles)|voiceover\s+script|write\s+(?:a\s+)?(?:video|voiceover|narration|podcast|audio)(?:\s+script)?|draft\s+(?:a\s+)?(?:video|voiceover|narration|podcast|audio))\b/i;

export const VOICE_PRESET_GUIDES: Record<VoicePreset, string> = {
  crisp:
    "Direct and economical while keeping the source register. Concrete where the source supplies concrete facts; varied rhythm without telegraphic fragments or a repeated template; confident only to the degree the source supports. Remove formulaic openers, replace inflated abstractions with the source's concrete fact, prefer plain verbs. Never impose a sentence-length target, active voice or short paragraphs on natural prose, and reject a rewrite that adds a comparison, judgment, promise, causal claim or personality the source did not contain.",
  warm:
    "Friendly, approachable, clear but not cold. Conversational without being casual; light contractions; occasional 'you' when helpful; a soft landing with a useful next step; at most one concrete example. No forced intimacy ('Hey friend!'), no exclamation stacks, no 'Let's dive in' or 'I hope this helps', and no invented anecdote or fact.",
  expert:
    "Confident without arrogance and authoritative only where evidence exists. Assertion, then evidence, then implication; specific contexts, names and quantified claims; acknowledge at least one real limit or edge case. Never perform credentials ('in my extensive experience', 'trust me', 'the data clearly shows' without data) and never hedge every claim.",
  story:
    "Narrative flow with one story and one point. Concrete sensory details, present-tense scenes, dialogue when possible, and an ending that lands on an image or moment rather than explaining the moral. Don't announce 'here's a story', stack examples or end with 'and that's when I learned'.",
};

export function normalizeVoice(value: unknown, fallback: VoicePreset = DEFAULT_VOICE): VoicePreset {
  const text = String(value ?? "").trim().toLowerCase();
  return (VOICE_PRESETS as readonly string[]).includes(text) ? (text as VoicePreset) : fallback;
}

export function voicePresetSummary(voice: unknown = DEFAULT_VOICE): string {
  const name = normalizeVoice(voice);
  return `Voice preset ${name}: ${VOICE_PRESET_GUIDES[name]}`;
}

export function humanizationNoteFor(
  taskType: string | null | undefined,
  prompt = "",
  voice: unknown = DEFAULT_VOICE,
): string {
  const task = String(taskType || "general").trim().toLowerCase();
  const text = String(prompt ?? "");
  const preset = normalizeVoice(voice);
  if (
    task === "media" ||
    ((task === "general" || task === "information") &&
      MEDIA_CUES.test(text) &&
      (MEDIA_NOTE_ACTION.test(text) || !WRITING_CUES.test(text)))
  ) {
    return (
      "[Humanization - Media]\n" +
      "Treat voicing, audio, video and compositing work as careful post-production, not template " +
      "generation. Start by calling `cardinal_humanize` with mode=\"guide\", medium=\"media\" for the " +
      "voicing/audio/video/compositing checklist and QC targets. For a voiceover, narration or podcast " +
      `script, write for the ear with the configured voice preset (${voicePresetSummary(preset)}), test ` +
      "names and terms aloud or with the voice engine, and audit the script with mode=\"audit\", " +
      "medium=\"writing\" (pass original=<source> when revising). For motion graphics, titles or overlay UI " +
      "source, audit with medium=\"ui\" to catch gradient, glow, emoji, type and motion slop. Keep real " +
      "footage, voices, names, numbers, pronunciation and claims exact; never invent footage, voices, " +
      "testimonials or data, and ask before paid generation or voice cloning. Keep cuts and transitions " +
      "motivated, use one motion and easing language, clean audio at the source, and verify loudness " +
      "(about -14 LUFS web, -16 LUFS podcast, -23 LUFS broadcast; true peak at or below -1 dBTP), sync, " +
      "captions and export specs. Preserve originals, work non-destructively, and probe the actual " +
      "render before claiming success."
    );
  }
  if (
    task === "documentation" ||
    task === "document-review" ||
    ((task === "general" || task === "information") && WRITING_CUES.test(text))
  ) {
    if (task === "document-review") {
      return (
        "[Humanization - Writing audit]\n" +
        "Audit prose without rewriting it unless asked. Start with a deterministic pass: " +
        "call `cardinal_humanize` with mode=\"audit\", medium=\"writing\" on the document text " +
        "(and pass original=<source> when comparing a rewrite). Report each issue with its exact " +
        "span, category, severity and contextual reason; separate objective defects from soft " +
        "register-dependent judgment calls; protect quotations, code, technical/legal wording, " +
        "negations, conditions and scope. Confirm scanner hits against the source, check fact " +
        "preservation (numbers, dates, names, URLs, quotes) and do not change anything unless the " +
        "user asks."
      );
    }
    return (
      "[Humanization - Writing]\n" +
      `Write like a careful human editor, not a template (${voicePresetSummary(preset)}). ` +
      "Lead with what the reader needs, use plain specific wording and simple verbs, vary sentence " +
      "rhythm, and use lists only for real steps or comparisons. Cut throat-clearing openers, filler, " +
      "buzzwords, forced triads, binary contrasts, staccato fragments, stacked hedges, significance " +
      "inflation, promotional language, vague attribution, generic conclusions and chatbot residue. " +
      "Keep code blocks, commands, paths, links, names, dates, numbers, quotations and warnings exact; " +
      "never trade accuracy or a needed next step for style. After rewriting existing text, call " +
      "`cardinal_humanize` with mode=\"audit\", medium=\"writing\", text=<draft> and original=<source> " +
      "to catch deterministic tells and missing facts."
    );
  }
  if ((task === "code" || task === "code-review" || task === "general") && UI_CUES.test(text)) {
    return (
      "[Humanization - UI design]\n" +
      "When the task touches a user interface (HTML/CSS/JSX/Tailwind, components, dashboards or " +
      "landing pages), unslop it before declaring it done. Audit the slop signs first and set a " +
      "direction from the product itself: Product, Character, World, Moments and Signature (never " +
      "'clean', 'modern', 'sleek', 'minimal' or 'premium'). Keep the product's features, content, " +
      "section order, real brand and real data; never invent features, claims, testimonials or fake " +
      "numbers. Fix in pass order: spacing (4px grid, one rhythm), color (tinted neutral ramp, three " +
      "text roles, one rare accent at 4.5:1; no hue gradients, gradient text, glows or blobs), icons " +
      "(one line set, 16/18px, 1.5 stroke; no emoji), copy (plain and specific, no exclamation marks " +
      "or greeting headlines, short labels, no hype), type (two or three weights, sentence case, " +
      "tabular numerals, no italic), layout (real app proportions, one primary plus at most one " +
      "secondary action, real hero visual or product preview), details (nested radii, quiet " +
      "hairlines, real charts), visuals (show the product; no glossy orbs, blobs or stock AI " +
      "imagery) and motion (one easing curve; no looping animation, transition-all, hover:scale or " +
      "parallax). Call `cardinal_humanize` with mode=\"audit\", medium=\"ui\" on edited UI source, or " +
      "mode=\"guide\", medium=\"ui\" for the full checklist and tokens."
    );
  }
  return "";
}

// ---------------------------------------------------------------------------
// Writing scanner data
// ---------------------------------------------------------------------------

type PhraseEntry = [phrase: string, category: string, severity: "hard" | "soft", suggestion: string];

const PHRASES: PhraseEntry[] = [
  ["here's the thing", "throat_clearing", "hard", "Cut the setup; start with the point."],
  ["the uncomfortable truth is", "throat_clearing", "hard", "State the fact directly."],
  ["it turns out that", "throat_clearing", "soft", "Cut the opener; state the fact."],
  ["it turns out", "throat_clearing", "soft", "Cut the opener; state the fact."],
  ["let me be clear", "throat_clearing", "hard", "Just state it."],
  ["the truth is", "throat_clearing", "hard", "State the fact directly."],
  ["i'm going to be honest", "throat_clearing", "hard", "Cut the framing; state the point."],
  ["i'll say it again", "throat_clearing", "hard", "Say it once."],
  ["can we talk about", "throat_clearing", "hard", "Start with the point."],
  ["here's what i find interesting", "throat_clearing", "hard", "Show the interesting fact directly."],
  ["here's the problem though", "throat_clearing", "hard", "State the problem."],
  ["let's be real", "throat_clearing", "hard", "Cut the performative opener."],
  ["here's the deal", "throat_clearing", "hard", "Cut the opener; state the deal."],
  ["here's what nobody tells you", "throat_clearing", "hard", "State the point without clickbait."],
  ["it's no secret that", "throat_clearing", "hard", "State it directly."],
  ["here's why", "throat_clearing", "soft", "Make the point; cut the announcement."],
  ["let's dive in", "throat_clearing", "hard", "Delete the workshop filler."],
  ["let's unpack", "throat_clearing", "hard", "Explain directly."],
  ["let's explore", "throat_clearing", "hard", "Explain directly."],
  ["let's examine", "throat_clearing", "hard", "Explain directly."],
  ["let's break this down", "throat_clearing", "hard", "Explain directly."],
  ["let's take a look", "throat_clearing", "hard", "Explain directly."],
  ["this is where it gets interesting", "throat_clearing", "hard", "Cut the delay."],
  ["it's worth noting", "filler", "soft", "Just note it."],
  ["it is worth noting", "filler", "soft", "Just note it."],
  ["it is important to note", "filler", "hard", "Cut the phrase and state the fact."],
  ["it's important to note", "filler", "hard", "Cut the phrase and state the fact."],
  ["it's worth mentioning", "filler", "soft", "Just mention it."],
  ["let that sink in", "emphasis_crutch", "hard", "Trust the content."],
  ["make no mistake", "emphasis_crutch", "hard", "Cut the dramatic positioning."],
  ["read that again", "emphasis_crutch", "hard", "Cut the condescending directive."],
  ["this cannot be overstated", "emphasis_crutch", "hard", "State the fact plainly."],
  ["why this matters", "emphasis_crutch", "soft", "Make the point; cut the meta framing."],
  ["the stakes are real", "emphasis_crutch", "soft", "Name the concrete consequence."],
  ["the struggle is real", "emphasis_crutch", "soft", "Name the concrete consequence."],
  ["trust me", "performative", "hard", "Show the evidence instead."],
  ["believe me", "performative", "hard", "Show the evidence instead."],
  ["buckle up", "performative", "hard", "Cut the hype."],
  ["it's a no-brainer", "performative", "hard", "Show the reasoning."],
  ["food for thought", "performative", "soft", "Make the point directly."],
  ["the elephant in the room", "performative", "soft", "Name the issue plainly."],
  ["it begs the question", "performative", "soft", "Ask the question or state the consequence."],
  ["here's what i mean", "meta_commentary", "hard", "Cut the scaffolding."],
  ["let me explain", "meta_commentary", "hard", "Just explain."],
  ["to put it simply", "meta_commentary", "hard", "Just put it simply."],
  ["in other words", "meta_commentary", "soft", "Say it right the first time."],
  ["if you think about it", "meta_commentary", "hard", "Cut the condescending setup."],
  ["as i mentioned", "meta_commentary", "soft", "Cut the redundant reference."],
  ["pro tip", "meta_commentary", "soft", "Cut the performative authority."],
  ["hot take", "meta_commentary", "soft", "Cut the performative casualness."],
  ["unpopular opinion", "meta_commentary", "soft", "State the claim directly."],
  ["plot twist:", "meta_commentary", "hard", "State the point without theater."],
  ["spoiler alert", "meta_commentary", "hard", "Cut the framing."],
  ["hint:", "meta_commentary", "soft", "Give the information directly."],
  ["at its core", "filler", "hard", "Cut the phrase."],
  ["in today's", "filler", "soft", "Cut the date framing; state the point."],
  ["in a world where", "filler", "hard", "Cut the framing."],
  ["in an era of", "filler", "hard", "Cut the framing."],
  ["at the end of the day", "filler", "hard", "Cut the phrase."],
  ["when it comes to", "filler", "soft", "Use 'for' or cut it."],
  ["the reality is", "filler", "soft", "State the reality directly."],
  ["in terms of", "filler", "soft", "Use 'for' or rephrase."],
  ["with that said", "filler", "hard", "Cut the transition."],
  ["that being said", "filler", "hard", "Cut the transition."],
  ["all things considered", "filler", "hard", "Cut the phrase."],
  ["by and large", "filler", "soft", "Cut the hedge."],
  ["for the most part", "filler", "soft", "Cut the hedge."],
  ["to be fair", "filler", "soft", "State the point directly."],
  ["to be honest", "filler", "soft", "Cut the implication of prior dishonesty."],
  ["needless to say", "filler", "hard", "Then don't say the framing."],
  ["it goes without saying", "filler", "hard", "Then don't say the framing."],
  ["the bottom line", "filler", "soft", "State the point."],
  ["the key takeaway", "filler", "soft", "State the point."],
  ["it's clear that", "filler", "soft", "Just state it."],
  ["it is clear that", "filler", "soft", "Just state it."],
  ["what's clear is", "filler", "soft", "Just state it."],
  ["in order to", "filler", "soft", "Use 'to'."],
  ["due to the fact that", "filler", "soft", "Use 'because'."],
  ["has the ability to", "filler", "soft", "Use 'can'."],
  ["at this point in time", "filler", "soft", "Use 'now'."],
  ["in the event that", "filler", "soft", "Use 'if'."],
  ["prior to", "filler", "soft", "Use 'before'."],
  ["subsequent to", "filler", "soft", "Use 'after'."],
  ["the vast majority of", "filler", "soft", "Use 'most'."],
  ["a large number of", "filler", "soft", "Use 'many'."],
  ["the fact that", "filler", "soft", "Cut and restructure."],
  ["navigate the complexities", "jargon", "hard", "Handling the specifics."],
  ["navigate uncertainty", "jargon", "hard", "Handle uncertainty."],
  ["navigate the landscape", "jargon", "hard", "Handle the situation."],
  ["lean into", "jargon", "soft", "Accept, embrace or commit to."],
  ["moving forward", "jargon", "soft", "Next, from now."],
  ["circle back", "jargon", "soft", "Return to or follow up."],
  ["touch base", "jargon", "soft", "Talk or check in."],
  ["on the same page", "jargon", "soft", "Aligned or agreed."],
  ["low-hanging fruit", "jargon", "soft", "Easy wins or quick fixes."],
  ["best-in-class", "jargon", "hard", "Leading or top-tier."],
  ["cutting-edge", "jargon", "hard", "Modern, advanced or specific."],
  ["deep dive", "jargon", "soft", "Analysis or examination."],
  ["delve into", "jargon", "hard", "Examine or explain."],
  ["delve deeper", "jargon", "hard", "Examine further."],
  ["double down", "jargon", "soft", "Commit or reinforce."],
  ["level up", "jargon", "soft", "Improve or advance."],
  ["game-changer", "jargon", "hard", "State the concrete effect."],
  ["game changer", "jargon", "hard", "State the concrete effect."],
  ["synergy", "jargon", "hard", "Cooperation or collaboration."],
  ["ecosystem", "jargon", "soft", "Environment or system."],
  ["stakeholder", "jargon", "soft", "Name the people involved."],
  ["value-add", "jargon", "soft", "Benefit or contribution."],
  ["thought leader", "jargon", "soft", "Expert or specialist."],
  ["actionable", "jargon", "soft", "Practical or concrete."],
  ["scalable", "jargon", "soft", "Expandable or say the actual scale."],
  ["streamline", "jargon", "soft", "Simplify or say what got shorter."],
  ["leverage", "jargon", "soft", "Use."],
  ["utilize", "jargon", "soft", "Use."],
  ["facilitate", "jargon", "soft", "Help or enable."],
  ["spearhead", "jargon", "soft", "Lead or start."],
  ["bolster", "jargon", "soft", "Support or strengthen."],
  ["harness", "jargon", "soft", "Use or apply."],
  ["foster", "jargon", "soft", "Build, encourage or create."],
  ["robust", "jargon", "soft", "Strong, solid or thorough."],
  ["comprehensive", "jargon", "soft", "Full, complete or thorough."],
  ["multifaceted", "jargon", "soft", "Complex or varied."],
  ["myriad", "jargon", "soft", "Many."],
  ["plethora", "jargon", "soft", "Many or plenty."],
  ["stands as a testament", "significance_inflation", "hard", "State the concrete fact."],
  ["serves as a testament", "significance_inflation", "hard", "State the concrete fact."],
  ["a testament to", "significance_inflation", "hard", "State the evidence."],
  ["leaves an indelible mark", "significance_inflation", "hard", "Cut the claim or give evidence."],
  ["pivotal moment", "significance_inflation", "hard", "Say what changed."],
  ["cornerstone of", "significance_inflation", "soft", "Name the concrete role."],
  ["underscore the importance", "significance_inflation", "hard", "State the concrete effect."],
  ["underscores the importance", "significance_inflation", "hard", "State the concrete effect."],
  ["plays a crucial role", "significance_inflation", "soft", "State the specific effect."],
  ["plays a pivotal role", "significance_inflation", "soft", "State the specific effect."],
  ["rich cultural heritage", "promotional", "hard", "Describe the actual history or place."],
  ["hidden gem", "promotional", "hard", "Name what is good and specific."],
  ["must-visit", "promotional", "hard", "Make a concrete recommendation."],
  ["world-class", "promotional", "hard", "State the concrete quality."],
  ["state-of-the-art", "promotional", "soft", "State the measured capability."],
  ["breathtaking", "promotional", "hard", "Name what is there."],
  ["vibrant", "promotional", "soft", "Describe the specific activity."],
  ["nestled in", "promotional", "soft", "Give the location plainly."],
  ["boasts", "promotional", "soft", "Use 'has' or describe it."],
  ["serves as a", "copula_avoidance", "soft", "Use 'is' or a direct verb."],
  ["functions as a", "copula_avoidance", "soft", "Use 'is' or a direct verb."],
  ["acts as a", "copula_avoidance", "soft", "Use 'is' or a direct verb."],
  ["constitutes a", "copula_avoidance", "soft", "Use a direct verb."],
  ["represents a vital", "copula_avoidance", "soft", "Name what it does."],
  ["treasure trove", "ai_vocabulary", "hard", "Collection or source."],
  ["tapestry", "ai_vocabulary", "hard", "Name the actual mix."],
  ["in today's fast-paced", "novelty_inflation", "hard", "Cut the framing."],
  ["fast-paced world", "novelty_inflation", "hard", "Cut the framing."],
  ["ever-evolving", "novelty_inflation", "hard", "Say what changed."],
  ["rapidly evolving", "novelty_inflation", "soft", "Say what changed."],
  ["revolutionize", "ai_vocabulary", "hard", "Say what it does."],
  ["revolutionise", "ai_vocabulary", "hard", "Say what it does."],
  ["transformative", "ai_vocabulary", "hard", "Say what changed."],
  ["groundbreaking", "ai_vocabulary", "hard", "State the actual novelty."],
  ["seamless", "ai_vocabulary", "hard", "Say what works without friction."],
  ["supercharge", "ai_vocabulary", "hard", "Say what it speeds up."],
  ["unlock", "ai_vocabulary", "soft", "Say what becomes possible."],
  ["ai-powered", "ai_vocabulary", "soft", "Say what the model does."],
  ["dive into", "ai_vocabulary", "soft", "Examine or open."],
  ["shed light", "ai_vocabulary", "soft", "Explain."],
  ["pave the way", "ai_vocabulary", "soft", "Enable or lead to."],
  ["testament", "ai_vocabulary", "soft", "Proof, evidence or state the fact."],
  ["showcase", "ai_vocabulary", "soft", "Show or demonstrate."],
  ["underscore", "ai_vocabulary", "soft", "Show or highlight."],
  ["pivotal", "ai_vocabulary", "soft", "Important or key, or cut."],
  ["crucial", "ai_vocabulary", "soft", "Important or key, or cut."],
  ["garner", "ai_vocabulary", "soft", "Get or earn."],
  ["enhance", "ai_vocabulary", "soft", "Improve or strengthen."],
  ["disrupt", "ai_vocabulary", "soft", "Change or challenge."],
  ["pivot", "ai_vocabulary", "soft", "Change or shift."],
  ["bandwidth", "jargon", "soft", "Capacity or time."],
  ["experts argue", "vague_attribution", "hard", "Name the experts or cite them."],
  ["experts say", "vague_attribution", "soft", "Name the source."],
  ["analysts predict", "vague_attribution", "hard", "Name the analysts or cite the forecast."],
  ["studies show", "vague_attribution", "soft", "Cite the study."],
  ["research suggests", "vague_attribution", "soft", "Cite the research."],
  ["many believe", "vague_attribution", "soft", "Name who believes it."],
  ["some say", "vague_attribution", "soft", "Name the source."],
  ["it is widely known", "vague_attribution", "soft", "State the evidence."],
  ["great question", "communication_artifact", "hard", "Cut the chatbot flattery."],
  ["i'd be happy to", "communication_artifact", "hard", "Cut the chatbot compliance."],
  ["i hope this helps", "communication_artifact", "hard", "Cut the chatbot sign-off."],
  ["let me know if you need anything else", "communication_artifact", "hard", "Cut the chatbot sign-off."],
  ["as an ai language model", "communication_artifact", "hard", "Delete the boilerplate."],
  ["as of my last", "knowledge_cutoff", "hard", "Delete the cutoff disclaimer."],
  ["my knowledge cutoff", "knowledge_cutoff", "hard", "Delete the cutoff disclaimer."],
  ["i think it's probably fair to say", "hedge_stack", "hard", "State the claim."],
  ["could potentially", "hedge_stack", "soft", "Drop the redundant hedge."],
  ["may possibly", "hedge_stack", "soft", "Drop the redundant hedge."],
  ["might possibly", "hedge_stack", "soft", "Drop the redundant hedge."],
  ["can potentially", "hedge_stack", "soft", "Drop the redundant hedge."],
];

const INTENSIFIERS = [
  "deeply", "truly", "fundamentally", "inherently", "literally", "inevitably",
  "essentially", "incredibly", "absolutely", "extremely", "really", "very",
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function phrasePattern(phrase: string): RegExp {
  const escaped = escapeRegExp(phrase).replace(/ /g, "\\s+").replace(/'/g, "['’]");
  const left = /^[A-Za-z0-9]/.test(phrase) ? "(?<![A-Za-z0-9_-])" : "";
  const right = /[A-Za-z0-9]$/.test(phrase) ? "(?![A-Za-z0-9_-])" : "";
  return new RegExp(left + escaped + right, "gi");
}

interface PhrasePattern {
  pattern: RegExp;
  category: string;
  severity: "hard" | "soft";
  suggestion: string;
}

const PHRASE_PATTERNS: PhrasePattern[] = [
  ...PHRASES.map(([phrase, category, severity, suggestion]) => ({
    pattern: phrasePattern(phrase),
    category,
    severity,
    suggestion,
  })),
  {
    pattern: new RegExp(`(?<![A-Za-z0-9_-])(?:${INTENSIFIERS.join("|")})(?![A-Za-z0-9_-])`, "gi"),
    category: "intensifier",
    severity: "soft",
    suggestion: "Cut the intensifier unless it carries measured meaning.",
  },
];

interface StructuralPattern {
  pattern: RegExp;
  category: string;
  severity: "hard" | "soft";
  suggestion: string;
}

const STRUCTURAL_PATTERNS: StructuralPattern[] = [
  {
    pattern: /\bnot because\b[^.!?\n]{1,120}[.!?]\s*because\b/gi,
    category: "binary_contrast",
    severity: "hard",
    suggestion: "State the reason in one sentence.",
  },
  {
    pattern: /\bfeels like\b[^.!?\n]{1,120}[.!?]\s*it['’]?s actually\b/gi,
    category: "binary_contrast",
    severity: "hard",
    suggestion: "State the diagnosis directly.",
  },
  {
    pattern: /\bnot only\b[^.!?\n]{1,120}\bbut also\b/gi,
    category: "negative_parallelism",
    severity: "hard",
    suggestion: "Use one direct sentence instead of the paired construction.",
  },
  {
    pattern:
      /\b(?:it['’]?s|it is|this is|that['’]?s)\s+not\s+(?:about|just|only)\b[^.!?\n]{1,90}[.!?]\s*(?:it['’]?s|it is|they['’]re|that['’]?s)\b/gi,
    category: "negative_parallelism",
    severity: "hard",
    suggestion: "State the point directly instead of the paired contrast.",
  },
  {
    pattern:
      /\b(?:it['’]?s|it is|this is|that['’]?s|isn['’]?t|is not|wasn['’]?t|was not|aren['’]?t|are not|weren['’]?t|were not)\s+just\b[^.;!?\n]{1,80}[,;—–-]\s*(?:it['’]?s|it (?:is|was)|they['’]?re|that['’]?s)\b/gi,
    category: "negative_parallelism",
    severity: "hard",
    suggestion: "State the contrast directly.",
  },
  {
    pattern: /\b(?:that['’]?s it\.\s+that['’]?s the|that['’]?s the [a-z][\w -]{0,30}\.)/gi,
    category: "dramatic_fragmentation",
    severity: "hard",
    suggestion: "Use a complete sentence.",
  },
  {
    pattern: /(?:^|[.!?]\s+)(?<finding>(?:full stop|period)\.)/gim,
    category: "emphasis_crutch",
    severity: "hard",
    suggestion: "Cut the one-word emphasis sentence.",
  },
  {
    pattern: /(?:^|[.!?]\s+|(?:\n\s*){2,})(?<finding>think about it:)/gim,
    category: "rhetorical_setup",
    severity: "hard",
    suggestion: "Cut the condescending setup.",
  },
  {
    pattern: /(?:^|[.!?]\s+)(?<finding>and that['’]?s okay\.)/gim,
    category: "rhetorical_setup",
    severity: "soft",
    suggestion: "Cut the unnecessary permission.",
  },
  {
    pattern: /^\s*-\s*\*\*[^*]{1,40}\*\*\s*:/gm,
    category: "bold_colon_listicle",
    severity: "soft",
    suggestion: "Convert repeated bold-label lines to prose or plain bullets.",
  },
  {
    pattern:
      /\b(?:the real|the actual|the true) (?:problem|issue|reason|question|answer) (?:is|isn['’]?t|was|wasn['’]?t)\b/gi,
    category: "throat_clearing",
    severity: "hard",
    suggestion: "State it directly.",
  },
  {
    pattern:
      /\b(?:the\s+|that\s+|this\s+)?(?:struggle|stakes|pain|threat|risk|danger|fear|hype|magic|hustle|grind|stress|pressure|burnout|concern|consequences|impact|tension|anxiety|disconnect|divide|need|demand|love|chemistry|connection|mechanic|feels?)\s+(?:is|are|was|were)\s+(?:very\s+|so\s+|all\s+too\s+)?real\b/gi,
    category: "emphasis_crutch",
    severity: "soft",
    suggestion: "State what is actually at stake.",
  },
  {
    pattern:
      /\b(?:why does this matter|what['’]?s the (?:real )?takeaway|why this matters|so what does (?:this|that) mean)\b[^.!?\n]{0,40}[?:]/gi,
    category: "rhetorical_question",
    severity: "soft",
    suggestion: "Answer directly instead of teeing up a self-Q&A.",
  },
  {
    pattern: /\b(?:could|may|might|can)\s+(?:potentially|possibly)\b/gi,
    category: "hedge_stack",
    severity: "soft",
    suggestion: "Drop the redundant hedge.",
  },
  {
    pattern: /^\s*(?:but\s+)?what does this mean for\b/gim,
    category: "rhetorical_question",
    severity: "soft",
    suggestion: "State the consequence directly.",
  },
  {
    pattern:
      /\bin this (?:article|section|post|guide|chapter|paper),?\s+(?:we|i)\s+(?:will|['’]ll|are going to|shall)\b/gi,
    category: "reader_addressing",
    severity: "soft",
    suggestion: "Start with the point.",
  },
  {
    pattern: /(?:^|[.!?]\s+)whether you['’]?re (?=[^.!?\n]{0,60}\b(?:a|an|just starting)\s)[^.!?\n]{1,60}\bor\b/gim,
    category: "reader_addressing",
    severity: "soft",
    suggestion: "Cut the audience-flattering opener.",
  },
  {
    pattern: /^(?:here are|these are|the top)\s+\d+\s+(?:reasons|things|takeaways|lessons|ways)\b/gim,
    category: "numbered_list_inflation",
    severity: "soft",
    suggestion: "List only the points that matter.",
  },
  {
    pattern: /\b(?:research|studies|data)\s+(?:shows?|finds?|proves?)\b/gi,
    category: "vague_attribution",
    severity: "soft",
    suggestion: "Cite the specific source or data.",
  },
];

// ---------------------------------------------------------------------------
// Fact constraints and preservation
// ---------------------------------------------------------------------------

const CONSTRAINT_PATTERNS: Array<[type: string, pattern: RegExp]> = [
  ["currency", /\$[\d,]+\.?\d*[KMBkmb]?(?:\s*(?:million|billion|thousand))?/g],
  ["percentage", /\d+\.?\d*%/g],
  ["date_iso", /\d{4}-\d{2}-\d{2}/g],
  ["date_quarter", /Q[1-4]\s+\d{4}/gi],
  [
    "date_natural",
    /(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}/gi,
  ],
  ["year", /\b(?:19|20)\d{2}\b/g],
  ["time", /\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|UTC|PST|EST|CST|MST|GMT)?/gi],
  ["url", /https?:\/\/[^\s)\]>"']+/g],
  ["email", /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g],
  ["code", /`[^`]+`/g],
  ["quote", /["“][^"“”]{10,}["”]/g],
  [
    "reference",
    /\b(?:Sections?|Sec\.|§|Articles?|Clauses?|Paragraphs?|Para\.|Figures?|Fig\.|Tables?|Appendix|Appendices|Schedule|Exhibit|Equations?|Eq\.|Chapters?|Rules?|Items?)\s+\d+[A-Za-z]?(?:\([a-z0-9]+\))?(?:[.\-]\d+)*/gi,
  ],
  ["version", /v?\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9]+)?/gi],
  ["and_or", /\band\/or\b/gi],
  [
    "measurement",
    /\d+\.?\d*\s*(?:ms|s|sec|min|hr|hour|day|week|month|year|KB|MB|GB|TB|kg|g|lb|oz|m|km|mi|ft|in|cm|mm|px|°C|°F)\b/gi,
  ],
  ["range", /\d+\.?\d*\s*[-–]\s*\d+\.?\d*(?:\s*(?:K|M|B|%|years?|months?|days?))?/gi],
  [
    "count",
    /\b\d+(?:,\d{3})*\s+(?:users?|customers?|employees?|companies?|teams?|people|engineers?|developers?|items?|products?|orders?|transactions?|requests?|queries?|rows?|records?)\b/gi,
  ],
  ["number", /(?<![\d.,])(?:\d{1,3}(?:,\d{3})+|\d{4,})(?![\d.,])/g],
];

export interface Constraint {
  type: string;
  value: string;
  start: number;
  end: number;
}

export interface PreservationResult {
  checked: number;
  kept: number;
  passed: boolean;
  missing: Array<{ type: string; value: string }>;
}

export function extractConstraints(text: string): Constraint[] {
  const source = String(text ?? "");
  const constraints: Constraint[] = [];
  const seen = new Set<string>();
  for (const [type, pattern] of CONSTRAINT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const key = `${start}:${end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      constraints.push({ type, value: match[0], start, end });
    }
  }
  for (const match of source.matchAll(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/g)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const overlaps = constraints.some((item) => !(end <= item.start || start >= item.end));
    if (overlaps) continue;
    const key = `${start}:${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    constraints.push({ type: "proper_noun", value: match[0], start, end });
  }
  constraints.sort((a, b) => a.start - b.start);
  return constraints;
}

function normalizeFact(value: string): string {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function digitTokens(value: string): string[] {
  return String(value ?? "").replace(/,/g, "").match(/\d+\.?\d*/g) ?? [];
}

function factPresent(
  kind: string,
  value: string,
  transformedNorm: string,
  transformedDigits: Set<string>,
): boolean {
  const normalized = normalizeFact(value);
  if (normalized && transformedNorm.includes(normalized)) return true;
  if (kind === "and_or") return /\band\/or\b|\bor\b/.test(transformedNorm);
  if (kind === "quote") {
    const core = normalizeFact(value.replace(/^["“]+|["”]+$/g, ""));
    return Boolean(core) && transformedNorm.includes(core);
  }
  if (
    [
      "currency", "percentage", "number", "year", "date_iso", "date_quarter",
      "date_natural", "time", "range", "count", "measurement", "version",
    ].includes(kind)
  ) {
    const wanted = digitTokens(value);
    return wanted.length > 0 && wanted.every((num) => transformedDigits.has(num));
  }
  return false;
}

export function validatePreservation(original: string, transformed: string): PreservationResult {
  const constraints = extractConstraints(original);
  const transformedNorm = normalizeFact(transformed);
  const transformedDigits = new Set(digitTokens(transformed));
  const missing = constraints
    .filter((item) => !factPresent(item.type, item.value, transformedNorm, transformedDigits))
    .map((item) => ({ type: item.type, value: item.value }));
  return {
    checked: constraints.length,
    kept: constraints.length - missing.length,
    passed: missing.length === 0,
    missing,
  };
}

// ---------------------------------------------------------------------------
// Writing audit: phrase scan + structure metrics
// ---------------------------------------------------------------------------

const ENGLISH_FUNCTION_WORDS = new Set(
  (
    "the and is are was were of to in that it for with on this but not you have be as at or we " +
    "they will would there their what which when from been has had its an by our your if than " +
    "then them these those about into over after before how why where who can could should do " +
    "does did so out just more most some such only also because while between through during being"
  ).split(/\s+/),
);

const CONNECTIVE_OPENERS =
  /^(however|moreover|furthermore|additionally|in addition|overall|consequently|nevertheless)\b/i;
const EVERY_OPENER_RE =
  /^every\s+[a-z][\w'-]*\s+(?:is|are|was|were|be|been|being|has|have|had|do|does|did|can|will|shall|must|should|would|may|might|[a-z]+(?:s|ed))\b/i;
const SIGNPOST_RE =
  /\b(first,|next,|having (?:covered|established)|in (?:this|the following|the next) section|as (?:mentioned|noted) (?:above|earlier)|let us turn|let's turn)\b/gi;
const CLOSER_RE =
  /,\s+(ensuring|highlighting|reflecting|allowing|enabling|underscoring|showcasing|emphasizing|fostering|driving|paving|reinforcing|solidifying|demonstrating|contributing to)\b[^.!?]*[.!?\"”]?$/i;
const CODA_START_RE =
  /^(ultimately,|in the end,|in conclusion|as we've seen|only time will tell|remember,|the future\b)/i;
const BOLD_COLON_RE = /^\s*[-*+]?\s*\*\*[^*]{1,40}\*\*\s*:/gm;
const TRIAD_RE = /\b[A-Za-z][A-Za-z-]+,\s+[A-Za-z][A-Za-z-]+,\s+and\s+[A-Za-z][A-Za-z-]+\b/g;
const STOPWORDS = new Set(
  (
    "the a an and or but in on at to for of with by from is are was were be been being have has " +
    "had do does did will would could should may might must can it its this that these those we " +
    "you they i he she as than if then so not no yes into over under our your their"
  ).split(/\s+/),
);

function isProbablyEnglish(text: string): boolean {
  const tokens = text.toLowerCase().match(/[a-z']+/g) ?? [];
  if (tokens.length < 15) return true;
  return tokens.filter((token) => ENGLISH_FUNCTION_WORDS.has(token)).length / tokens.length >= 0.1;
}

function maskIgnoredSpans(text: string, includeQuoted = false): string {
  const blank = (match: string): string => match.replace(/[^\n]/g, " ");
  let masked = text.replace(/```[\s\S]*?```/g, blank);
  masked = masked.replace(/`[^`\n]+`/g, blank);
  if (includeQuoted) return masked;
  masked = masked.replace(/^>.*$/gm, blank);
  masked = masked.replace(/"[^"]*"/g, blank);
  masked = masked.replace(/“[^”]*”/g, blank);
  return masked;
}

function position(text: string, offset: number): [number, number] {
  const lineStart = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  let line = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++;
  return [line, offset - lineStart + 1];
}

function lineAt(text: string, offset: number): string {
  const start = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  let end = text.indexOf("\n", offset);
  if (end < 0) end = text.length;
  const line = text.slice(start, end).trim();
  return line.length <= 160 ? line : `${line.slice(0, 157)}...`;
}

function stripMarkdownForProse(text: string): string {
  const withoutCode = text.replace(/```[\s\S]*?```/g, "\n\n");
  const kept: string[] = [];
  for (let line of withoutCode.split("\n")) {
    if (/^\s*>/.test(line) || /^\s{0,3}#{1,6}\s+/.test(line)) {
      kept.push("");
      continue;
    }
    line = line.replace(/^\s*[-*+]\s+/, "").replace(/^\s*\d+[.)]\s+/, "");
    line = line.replace(/\*\*([^*]+)\*\*/g, "$1");
    kept.push(line);
  }
  return kept.join("\n");
}

function paragraphs(text: string): string[] {
  const stripped = stripMarkdownForProse(text);
  return stripped
    .split(/\n\s*\n/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function words(text: string): string[] {
  return (text.match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)?/g) ?? []).map((word) => word.toLowerCase());
}

function splitSentences(text: string): string[] {
  const parts = text.split(/([.!?]["”]?)\s+(?=["“]?[A-Z])/);
  const sentences: string[] = [];
  let current = "";
  for (const part of parts) {
    if (/^[.!?]["”]?$/.test(part)) {
      current += part;
      if (current.trim()) sentences.push(current.trim());
      current = "";
    } else {
      current += part;
    }
  }
  if (current.trim()) sentences.push(current.trim());
  return sentences;
}

function cv(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (mean === 0) return 0;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

function contentBigrams(text: string): Set<string> {
  const tokens = words(text).filter((word) => word.length > 3 && !STOPWORDS.has(word));
  const result = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) result.add(`${tokens[i]} ${tokens[i + 1]}`);
  return result;
}

function intersectionSize<T>(left: Set<T>, right: Set<T>): number {
  let count = 0;
  for (const value of left) if (right.has(value)) count++;
  return count;
}

export interface StructureFlag {
  metric: string;
  value: number;
  threshold: string;
  severity: "soft";
  detail: string;
  suggestion: string;
}

function structureFlag(
  metric: string,
  value: number,
  threshold: string,
  detail: string,
  suggestion: string,
): StructureFlag {
  return { metric, value, threshold, severity: "soft", detail, suggestion };
}

function scanStructure(text: string, genre: string): { flags: StructureFlag[]; metrics: Record<string, number | boolean> } {
  const proseParagraphs = paragraphs(text);
  const proseText = proseParagraphs.join("\n\n");
  const sentences = splitSentences(proseText);
  const sentenceLengths = sentences.map((sentence) => words(sentence).length);
  const proseWords = words(proseText);
  const paraLengths = proseParagraphs.map((paragraph) => words(paragraph).length);
  const metrics: Record<string, number | boolean> = {
    sentence_burstiness: Number(cv(sentenceLengths).toFixed(3)),
    summary_sandwich: 0,
    paragraph_cv: Number(cv(paraLengths).toFixed(3)),
    sentence_mean_len: sentenceLengths.length
      ? Number((sentenceLengths.reduce((sum, value) => sum + value, 0) / sentenceLengths.length).toFixed(1))
      : 0,
    triad_density: proseWords.length
      ? Number(((text.match(TRIAD_RE)?.length ?? 0) / proseWords.length * 1000).toFixed(3))
      : 0,
    em_dash_per_1k: proseWords.length
      ? Number((((text.match(/—/g)?.length ?? 0) / proseWords.length) * 1000).toFixed(3))
      : 0,
    bold_colon_listicle_count: text.match(BOLD_COLON_RE)?.length ?? 0,
    one_line_staccato_share: 0,
    connective_paragraph_openers: 0,
    every_template_openers: 0,
    signpost_density: 0,
    opener_unique_ratio: 0,
    top_opener_share: 0,
    max_consecutive_opener: 0,
    participial_closer_share: 0,
    conclusion_coda: false,
    max_staccato_run: 0,
    paragraph_count: proseParagraphs.length,
    sentence_count: sentences.length,
    word_count: proseWords.length,
  };
  const flags: StructureFlag[] = [];
  const suppressions = genre === "docs" ? new Set(["bold_colon_listicle"]) : genre === "social" ? new Set(["one_line_staccato"]) : new Set<string>();

  if (proseParagraphs.length >= 2) {
    const first = contentBigrams(proseParagraphs[0]);
    const last = contentBigrams(proseParagraphs[proseParagraphs.length - 1]);
    const union = new Set([...first, ...last]);
    metrics.summary_sandwich = union.size
      ? Number((intersectionSize(first, last) / union.size).toFixed(3))
      : 0;
  }
  if (sentences.length >= 8 && Number(metrics.sentence_burstiness) < 0.55) {
    flags.push(
      structureFlag(
        "sentence_burstiness",
        Number(metrics.sentence_burstiness),
        "< 0.55 over at least 8 prose sentences",
        "Sentence lengths are unusually uniform for running prose.",
        "Vary sentence length and cadence; confirm whether formal reference prose needs the uniformity.",
      ),
    );
  }
  if (proseParagraphs.length >= 3) {
    let coda = CODA_START_RE.test(proseParagraphs[proseParagraphs.length - 1]);
    if (!coda) {
      coda =
        intersectionSize(
          contentBigrams(proseParagraphs[0]),
          contentBigrams(proseParagraphs[proseParagraphs.length - 1]),
        ) >= 2;
    }
    metrics.conclusion_coda = coda;
    if (coda) {
      flags.push(
        structureFlag(
          "conclusion_coda",
          1,
          "stock coda opener or 2+ repeated first-paragraph bigrams in the last paragraph",
          "The ending reads like a recap or moral coda instead of a concrete final point.",
          "Cut the wrap-up or end on a specific fact.",
        ),
      );
    }
  }
  if (Number(metrics.bold_colon_listicle_count) >= 3 && !suppressions.has("bold_colon_listicle")) {
    flags.push(
      structureFlag(
        "bold_colon_listicle",
        Number(metrics.bold_colon_listicle_count),
        ">= 3 bold-label colon lines",
        "The raw Markdown has repeated bold-label listicle formatting.",
        "Convert to prose or plain bullets, or keep only real reference labels.",
      ),
    );
  }
  if (proseParagraphs.length > 0) {
    let oneLine = 0;
    for (const paragraph of proseParagraphs) {
      const paraSentences = splitSentences(paragraph);
      if (paraSentences.length === 1 && words(paraSentences[0]).length < 12) oneLine++;
    }
    metrics.one_line_staccato_share = Number((oneLine / proseParagraphs.length).toFixed(3));
    if (
      proseParagraphs.length >= 6 &&
      Number(metrics.one_line_staccato_share) > 0.6 &&
      !suppressions.has("one_line_staccato")
    ) {
      flags.push(
        structureFlag(
          "one_line_staccato",
          Number(metrics.one_line_staccato_share),
          "> 0.60 over at least 6 paragraphs",
          "Most paragraphs are short single-sentence beats.",
          "Merge related beats and vary paragraph length.",
        ),
      );
    }
  }
  const connective = proseParagraphs.filter((paragraph) => CONNECTIVE_OPENERS.test(paragraph)).length;
  metrics.connective_paragraph_openers = connective;
  if (connective >= 3 || (proseParagraphs.length >= 8 && connective / proseParagraphs.length > 0.4)) {
    flags.push(
      structureFlag(
        "connective_paragraph_openers",
        connective,
        ">= 3 paragraphs or > 40% of 8+ paragraphs",
        "Paragraphs repeatedly open with formal transition words.",
        "Replace scaffold openers with specific topic sentences.",
      ),
    );
  }
  const everyOpeners = proseParagraphs.filter((paragraph) => EVERY_OPENER_RE.test(paragraph)).length;
  metrics.every_template_openers = everyOpeners;
  if (everyOpeners >= 2) {
    flags.push(
      structureFlag(
        "every_template_openers",
        everyOpeners,
        ">= 2 paragraphs opening 'Every <noun> <verb>'",
        "Paragraphs repeatedly open on the same template.",
        "Vary the paragraph openings.",
      ),
    );
  }
  if (proseWords.length > 0) {
    const signposts = proseText.match(SIGNPOST_RE)?.length ?? 0;
    metrics.signpost_density = Number(((signposts / proseWords.length) * 100).toFixed(3));
    if (proseWords.length >= 150 && Number(metrics.signpost_density) > 0.6) {
      flags.push(
        structureFlag(
          "signpost_density",
          Number(metrics.signpost_density),
          "> 0.6 per 100 prose words, minimum 150 words",
          "The text over-explains its own structure.",
          "Remove roadmap language unless the genre needs it.",
        ),
      );
    }
  }
  if (sentences.length >= 5) {
    const openers: string[] = [];
    for (const sentence of sentences) {
      const ws = words(sentence);
      if (ws.length > 0) openers.push(ws[0]);
    }
    const enumeration = new Set(["the", "a", "an", "section", "chapter", "figure", "table", "step", "part", "appendix"]);
    const counted = openers.filter((opener) => !enumeration.has(opener));
    let topCount = 0;
    if (counted.length > 0) {
      const counts = new Map<string, number>();
      for (const opener of counted) counts.set(opener, (counts.get(opener) ?? 0) + 1);
      topCount = Math.max(...counts.values());
      metrics.opener_unique_ratio = Number((counts.size / counted.length).toFixed(3));
      metrics.top_opener_share = Number((topCount / counted.length).toFixed(3));
    }
    let run = 0;
    let maxRun = 0;
    let previous: string | null = null;
    for (const opener of counted) {
      run = opener === previous ? run + 1 : 1;
      previous = opener;
      maxRun = Math.max(maxRun, run);
    }
    metrics.max_consecutive_opener = maxRun;
    const topRepeat = Number(metrics.top_opener_share) > 0.25 && topCount >= 4;
    if (Number(metrics.opener_unique_ratio) < 0.55 || topRepeat || maxRun >= 4) {
      flags.push(
        structureFlag(
          "opener_repetition",
          Number(metrics.opener_unique_ratio),
          "unique ratio < 0.55, one opener > 25% with 4+ uses, or 4 identical consecutive openers",
          "Sentence openings repeat in a template-like rhythm.",
          "Rewrite repeated starts; step-by-step docs may need repeated imperative openers.",
        ),
      );
    }
  }
  if (sentences.length > 0) {
    const closerCount = sentences.filter((sentence) => CLOSER_RE.test(sentence)).length;
    metrics.participial_closer_share = Number((closerCount / sentences.length).toFixed(3));
    if (sentences.length >= 8 && Number(metrics.participial_closer_share) >= 0.15) {
      flags.push(
        structureFlag(
          "participial_closer_share",
          Number(metrics.participial_closer_share),
          ">= 0.15 over at least 8 prose sentences",
          "Many sentences end with editorial -ing consequence tails.",
          "Make the consequence concrete or cut the tail.",
        ),
      );
    }
  }
  const staccatoUnits = text
    .split(/\s*[—;]\s*|(?<=[.!?])\s+/)
    .map((unit) => unit.trim())
    .filter(Boolean);
  let staccatoRun = 0;
  let maxStaccatoRun = 0;
  for (const unit of staccatoUnits) {
    if (words(unit).length <= 5) {
      staccatoRun++;
      maxStaccatoRun = Math.max(maxStaccatoRun, staccatoRun);
    } else {
      staccatoRun = 0;
    }
  }
  metrics.max_staccato_run = maxStaccatoRun;
  if (maxStaccatoRun >= 4) {
    flags.push(
      structureFlag(
        "staccato_run",
        maxStaccatoRun,
        ">= 4 consecutive sentence-like units of <= 5 words",
        "A run of tiny clipped sentences reads as staccato AI cadence.",
        "Join related beats or vary sentence length.",
      ),
    );
  }
  return { flags, metrics };
}

export interface WritingFinding {
  category: string;
  severity: "hard" | "soft";
  line: number;
  column: number;
  evidence: string;
  context: string;
  suggestion: string;
}

export interface WritingAudit {
  medium: "writing";
  genre: string;
  non_english: boolean;
  findings: WritingFinding[];
  flags: StructureFlag[];
  metrics: Record<string, number | boolean>;
  counts: { hard: number; soft: number; total: number };
  preservation: PreservationResult | null;
}

export function auditWriting(
  text: string,
  options: { original?: string; genre?: string; includeQuoted?: boolean } = {},
): WritingAudit {
  const source = String(text ?? "");
  const genre = ["prose", "docs", "social"].includes(options.genre ?? "") ? String(options.genre) : "prose";
  const result: WritingAudit = {
    medium: "writing",
    genre,
    non_english: false,
    findings: [],
    flags: [],
    metrics: {},
    counts: { hard: 0, soft: 0, total: 0 },
    preservation: options.original !== undefined ? validatePreservation(options.original, source) : null,
  };
  if (!source.trim()) return result;
  if (!isProbablyEnglish(source)) {
    result.non_english = true;
    return result;
  }
  const scanText = maskIgnoredSpans(source, Boolean(options.includeQuoted));
  const findings: WritingFinding[] = [];
  const seen = new Set<string>();
  const addFinding = (start: number, end: number, category: string, severity: "hard" | "soft", suggestion: string) => {
    if (start < 0 || end <= start) return;
    const key = `${start}:${end}:${category}`;
    if (seen.has(key)) return;
    seen.add(key);
    const [line, column] = position(source, start);
    let evidence = source.slice(start, end).trim();
    if (evidence.length > 120) evidence = `${evidence.slice(0, 117)}...`;
    findings.push({
      category,
      severity,
      line,
      column,
      evidence,
      context: lineAt(source, start),
      suggestion,
    });
  };
  for (const entry of PHRASE_PATTERNS) {
    for (const match of scanText.matchAll(entry.pattern)) {
      const start = match.index ?? 0;
      addFinding(start, start + match[0].length, entry.category, entry.severity, entry.suggestion);
    }
  }
  for (const entry of STRUCTURAL_PATTERNS) {
    for (const match of scanText.matchAll(entry.pattern)) {
      const groups = match.groups as Record<string, string | undefined> | undefined;
      if (groups?.finding !== undefined) {
        const offset = match[0].indexOf(groups.finding);
        const start = (match.index ?? 0) + Math.max(0, offset);
        addFinding(start, start + groups.finding.length, entry.category, entry.severity, entry.suggestion);
      } else {
        const start = match.index ?? 0;
        addFinding(start, start + match[0].length, entry.category, entry.severity, entry.suggestion);
      }
    }
  }
  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.category.localeCompare(b.category));
  const structure = scanStructure(source, genre);
  const hard = findings.filter((item) => item.severity === "hard").length;
  result.findings = findings;
  result.flags = structure.flags;
  result.metrics = structure.metrics;
  result.counts = { hard, soft: findings.length - hard, total: findings.length };
  return result;
}

// ---------------------------------------------------------------------------
// UI scanner
// ---------------------------------------------------------------------------

interface UiRule {
  name: string;
  pattern: RegExp;
  category: string;
  severity: "hard" | "soft";
  fix: string;
}

const UI_RULES: UiRule[] = [
  {
    name: "gradient_text",
    pattern: /bg-clip-text[^\n]{0,120}text-transparent|text-transparent[^\n]{0,120}bg-clip-text|background-clip\s*:\s*text/gi,
    category: "surfaces",
    severity: "hard",
    fix: "Use solid primary text color.",
  },
  {
    name: "colored_glow",
    pattern:
      /shadow-\[[^\]]*(?:rgba?\([^)]*\)|#[0-9a-fA-F]{3,8})[^\]]*\]|drop-shadow-\[|shadow-(?:purple|violet|indigo|fuchsia|pink|rose|blue|cyan)-\d{2,3}|(?:box|drop)-shadow\s*:[^;\n]*(?:rgba?\([^)]*\)|#[0-9a-fA-F]{3,8})/gi,
    category: "surfaces",
    severity: "hard",
    fix: "Remove colored glows; use surface steps and hairlines for depth.",
  },
  {
    name: "blur_blob",
    pattern: /blur-(?:2xl|3xl)|blur-\[[1-9]\d*px\]|filter\s*:\s*blur\(|radial-gradient\(/gi,
    category: "surfaces",
    severity: "soft",
    fix: "Remove decorative blobs and color washes behind content.",
  },
  {
    name: "neon_border",
    pattern:
      /border-(?:purple|violet|indigo|fuchsia|pink|blue|cyan|emerald|green)-\d{3}|ring-(?:purple|violet|indigo|fuchsia|pink|blue|cyan|emerald|green)-\d{3}/gi,
    category: "surfaces",
    severity: "soft",
    fix: "Use a quiet hairline at 6-10% opacity.",
  },
  {
    name: "glass_card",
    pattern: /backdrop-blur[^\n]{0,80}(?:bg-white\/\d+|border-white\/\d+)/gi,
    category: "surfaces",
    severity: "soft",
    fix: "Use a plain raised surface with a hairline.",
  },
  {
    name: "emoji",
    pattern: /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/gu,
    category: "icons",
    severity: "hard",
    fix: "Replace emoji icons/labels with one line icon set or plain text.",
  },
  {
    name: "tracked_uppercase",
    pattern:
      /uppercase[^\n]{0,80}tracking-(?:widest|wider|wide)|tracking-(?:widest|wider|wide)[^\n]{0,80}uppercase|text-transform\s*:\s*uppercase/gi,
    category: "type",
    severity: "hard",
    fix: "Use sentence case with normal or slightly open tracking.",
  },
  {
    name: "heavy_heading",
    pattern:
      /<(?:h[1-3])[^>]{0,160}font-(?:bold|extrabold|black)|<(?:h[1-3])[^>]{0,160}fontWeight\s*:\s*(?:700|800|900)|text-(?:[3-6]xl)[^>\n]{0,80}font-(?:bold|extrabold|black)|font-(?:extrabold|black)\b/gi,
    category: "type",
    severity: "soft",
    fix: "Use weights 400-500 (600 rarely) and let size carry hierarchy.",
  },
  {
    name: "negative_tracking_small",
    pattern: /text-(?:xs|sm)\b[^\n]{0,80}tracking-tight|tracking-tight[^\n]{0,80}text-(?:xs|sm)/gi,
    category: "type",
    severity: "soft",
    fix: "Never use negative tracking on small text.",
  },
  {
    name: "italic_emphasis",
    pattern: /<em\b|\bitalic\b|font-style\s*:\s*italic/gi,
    category: "type",
    severity: "soft",
    fix: "Use color or weight instead of italic emphasis.",
  },
  {
    name: "greeting_headline",
    pattern: /\b(?:welcome back|hi there|hello,|hey there)\b[^\n]{0,60}[!,👋]|أهلاً بعودتك|ברוך שובך/gi,
    category: "copy",
    severity: "hard",
    fix: "Title the page or period instead of greeting the user.",
  },
  {
    name: "exclamation",
    pattern:
      />[^<>{}]{0,80}[A-Za-z][^<>{}]{0,80}!{1,2}[^<>{}]{0,40}<|["'`][^"'`\n]{0,80}[A-Za-z][^"'`\n]{0,80}!{1,2}[^"'`\n]{0,40}["'`]/gi,
    category: "copy",
    severity: "soft",
    fix: "Remove exclamation marks from interface text.",
  },
  {
    name: "placeholder_copy",
    pattern:
      /placeholder\s*=\s*["'`](?:Search|Type|Enter|Ask|What)[^"'`]{0,60}(?:\.\.\.|…)|>\s*(?:Search anything|Type here|What's on your mind)[^<]{0,40}</gi,
    category: "copy",
    severity: "soft",
    fix: "Use a short label such as 'Search'.",
  },
  {
    name: "hype_copy",
    pattern:
      /\b(?:supercharge|seamless(?:ly)?|unlock|magic(?:al)?|revolutioni[sz]e|game[- ]chang(?:er|ing)|ai-powered|world-class|best-in-class|next-level|cutting-edge|transformative|effortless)\b/gi,
    category: "copy",
    severity: "soft",
    fix: "Say what the thing actually does.",
  },
  {
    name: "fake_data",
    pattern: /\b123,456\b|\b\d{3},\d{6}\b|\[X\]|Lorem ipsum|John Doe|Jane Doe/gi,
    category: "copy",
    severity: "soft",
    fix: "Use plausible mock data or a visibly marked slot for real facts.",
  },
  {
    name: "badge_slop",
    pattern: /\b(?:PRO|New|Beta)\b[^\n]{0,8}[✨🚀]|badge[^\n]{0,40}\b(?:PRO|New|Beta)\b/gi,
    category: "components",
    severity: "soft",
    fix: "Remove decorative badges or make them quiet text.",
  },
  {
    name: "looping_animation",
    pattern: /animate-(?:pulse|ping|bounce|shimmer)|animation\s*:[^;\n]*(?:pulse|ping|shimmer|infinite|bounce)/gi,
    category: "motion",
    severity: "hard",
    fix: "Keep motion only when it explains something; remove decorative loops.",
  },
  {
    name: "transition_all",
    pattern: /\btransition-all\b|transition\s*:\s*all\b/gi,
    category: "motion",
    severity: "soft",
    fix: "Name the animated properties (colors, opacity, transform).",
  },
  {
    name: "hover_scale",
    pattern: /hover:scale-\d+|hover\s*:\s*scale\([^)]*\)/gi,
    category: "motion",
    severity: "soft",
    fix: "Use a color or surface step on hover, a tiny press scale only.",
  },
  {
    name: "parallax_scroll",
    pattern: /\bparallax\b|data-aos\b|animate-on-scroll|scroll-trigger|gsap\.?registerPlugin\([^)]*ScrollTrigger/gi,
    category: "motion",
    severity: "soft",
    fix: "Keep the layout static or use one purposeful entrance.",
  },
  {
    name: "bouncy_motion",
    pattern: /\bspring\b[^\n]{0,60}\b(?:bounce|overshoot|stiffness|damping)\b|cubic-bezier\([^)]*1\.[2-9]/gi,
    category: "motion",
    severity: "soft",
    fix: "Use one ease-out curve without bounce or overshoot.",
  },
  {
    name: "layout_animation",
    pattern:
      /\btransition-(?:all|height|width|top|left|right|bottom|margin|padding)\b|transition\s*:\s*(?:all|height|width|top|left|right|bottom|margin|padding)\b/gi,
    category: "motion",
    severity: "hard",
    fix: "Animate only color, background, border, opacity and transform.",
  },
  {
    name: "glossy_visual",
    pattern: /\b(?:glossy|blob|orbs?|nebula|hologram|liquid chrome|floating cube|glowing brain)\b/gi,
    category: "visuals",
    severity: "soft",
    fix: "Replace decorative filler with a real product visual or preview.",
  },
  {
    name: "stat_mini_chart",
    pattern: /\bsparkline\b|\bmini[-_ ]?(?:bar|chart|spark)\b/gi,
    category: "components",
    severity: "soft",
    fix: "Stat cards need a label, figure and change, not decorative mini charts.",
  },
];

export interface UiFinding {
  category: string;
  severity: "hard" | "soft";
  line: number;
  column: number;
  evidence: string;
  context: string;
  fix: string;
}

export interface UiAudit {
  medium: "ui";
  path: string;
  findings: UiFinding[];
  counts: { hard: number; soft: number; total: number };
}

export function isUiSource(text: string): boolean {
  const value = String(text ?? "");
  return (
    /<\s*(?:html|body|div|span|button|section|header|nav|main|svg|style|template)\b|className\s*=|class\s*=|style\s*=\s*\{|^\s*[.#@][\w-]+\s*[{\[],/im.test(
      value,
    ) ||
    /\b(?:flex|grid|rounded-|px-\d|py-\d|text-(?:xs|sm|xl)|bg-gradient|tailwind)\b/i.test(value)
  );
}

export function auditUi(text: string, options: { path?: string } = {}): UiAudit {
  const source = String(text ?? "");
  const lines = source.split("\n");
  const findings: UiFinding[] = [];
  const seen = new Set<string>();

  const add = (
    start: number,
    category: string,
    severity: "hard" | "soft",
    fix: string,
    evidence: string,
  ) => {
    const [line, column] = position(source, start);
    const key = `${line}:${column}:${category}`;
    if (seen.has(key)) return;
    seen.add(key);
    let snippet = evidence.trim();
    if (snippet.length > 120) snippet = `${snippet.slice(0, 117)}...`;
    findings.push({
      category,
      severity,
      line,
      column,
      evidence: snippet,
      context: lineAt(source, start),
      fix,
    });
  };

  lines.forEach((line, index) => {
    const lower = line.toLowerCase();
    if (
      lower.includes("gradient") ||
      /\b(?:from|via|to)-(?:purple|violet|indigo|fuchsia|magenta|pink|blue|sky|cyan|rose)-\d/.test(lower)
    ) {
      const hueHits = new Set(
        lower.match(/(?:purple|violet|indigo|fuchsia|magenta|pink|blue|sky|cyan|rose)/g) ?? [],
      );
      if (hueHits.size >= 2 && (lower.includes("gradient") || /\b(?:from|via|to)-/.test(lower))) {
        const offset = lines.slice(0, index).join("\n").length + (index > 0 ? 1 : 0);
        add(
          offset,
          "hue_gradient",
          "hard",
          "Use one neutral surface; keep color in the accent or a meaningful moment.",
          line,
        );
      }
    }
  });

  for (const rule of UI_RULES) {
    for (const match of source.matchAll(rule.pattern)) {
      const start = match.index ?? 0;
      add(start, rule.category, rule.severity, rule.fix, match[0]);
    }
  }

  const arbitrary = /(?:m[trblxy]?|p[trblxy]?|gap|space-[xy]|h|w|size|top|left|right|bottom|inset|rounded)-\[(\d+(?:\.\d+)?)px\]/gi;
  const offending = [...source.matchAll(arbitrary)].filter((match) => Number(match[1]) % 4 !== 0);
  const reportedValues = new Set<string>();
  for (const match of offending) {
    if (reportedValues.size >= 4) break;
    if (reportedValues.has(match[0])) continue;
    reportedValues.add(match[0]);
    add(
      match.index ?? 0,
      "spacing",
      "soft",
      "Use steps on the 4px scale instead of arbitrary values.",
      match[0],
    );
  }

  const pills = [...source.matchAll(/\brounded-full\b/gi)];
  if (pills.length >= 6) {
    add(
      pills[0].index ?? 0,
      "components",
      "soft",
      "Use radius by size and nested-radius math instead of pills everywhere.",
      `pill_overuse: ${pills.length} occurrences`,
    );
  }

  const trailing = [...source.matchAll(/<(?:button|label)[^>]*>[^<]{1,60}(?<!\.)\.(?!\.)\s*<\/(?:button|label)>/gi)];
  for (const match of trailing) {
    add(
      match.index ?? 0,
      "copy",
      "soft",
      "Labels and buttons end without a period.",
      match[0],
    );
  }

  const hasRtl = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(source);
  if (hasRtl) {
    const root = /<(?:html|body)\b/i.exec(source);
    if (root && !/^<(?:html|body)\b[^>]*\bdir\s*=\s*["']rtl["']/i.test(root[0])) {
      add(
        root.index,
        "rtl_direction",
        "hard",
        "Set dir=\"rtl\" and the right lang on the root; use logical properties.",
        "missing dir=\"rtl\" on root",
      );
    }
    const physical = /\b(?:ml|mr|pl|pr|left|right|text-left|text-right)-/gi;
    for (const match of source.matchAll(physical)) {
      add(
        match.index ?? 0,
        "rtl_logical_properties",
        "soft",
        "Use logical properties: ms-*/me-*/ps-*/pe-*/start-*/end-*/text-start.",
        match[0],
      );
    }
    if (/[\u0660-\u0669\u06F0-\u06F9]/.test(source) && /[0-9]/.test(source)) {
      const digitMatch = /[\u0660-\u0669\u06F0-\u06F9]/.exec(source);
      if (digitMatch) {
        add(digitMatch.index, "rtl_digits", "soft", "Use one digit system across the screen.", digitMatch[0]);
      }
    }
  }

  const hasCjk = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(source);
  if (hasCjk) {
    const root = /<(?:html|body)\b/i.exec(source);
    if (root && !/<(?:html|body)\b[^>]*\blang\s*=/i.test(root[0])) {
      add(
        root.index,
        "cjk_lang",
        "soft",
        "Set lang (ko, ja, zh-Hans or zh-Hant) and load a family drawn for the script.",
        "missing lang attribute on root",
      );
    }
    for (const match of source.matchAll(/\bitalic\b|font-style\s*:\s*italic/gi)) {
      add(
        match.index ?? 0,
        "cjk_italic",
        "soft",
        "CJK fonts have no real italic; use weight or color.",
        match[0],
      );
    }
  }

  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.category.localeCompare(b.category));
  const hard = findings.filter((item) => item.severity === "hard").length;
  return {
    medium: "ui",
    path: String(options.path ?? ""),
    findings,
    counts: { hard, soft: findings.length - hard, total: findings.length },
  };
}

// ---------------------------------------------------------------------------
// Guides
// ---------------------------------------------------------------------------

export function buildWritingGuide(preset: unknown = DEFAULT_VOICE): string {
  const voice = normalizeVoice(preset);
  return (
    "[Humanization - Writing guide] (adapted from theclaymethod/unslop, MIT)\n" +
    "Contract: read the whole source first, including headings and endings. Find the smallest span with a concrete " +
    "defect and explain what it obscures, repeats, exaggerates or contradicts. Empty framing can go only when " +
    "deletion costs no meaning. Edit only confirmed defects; copy other sentences byte-for-byte in order. With no " +
    "findings return the source exactly. Preserve facts, scope, attribution, code, quotations, register and " +
    "uncertainty; keep 'never', 'must' and 'all' exactly where they define requirements. A preset changes delivery " +
    "only. Replace vague headings or praise with the actor, action or result in the source; do not fix a scanner hit " +
    "by inventing a claim. For a list, return one validated replacement per item.\n\n" +
    `${voicePresetSummary(voice)}\n\n` +
    "Audit findings to cut or question: throat-clearing openers; filler and stacked hedges; business jargon " +
    "(delve, leverage, robust, comprehensive, landscape, seamless, showcase, testament, underscore, pivotal); " +
    "significance inflation and promotional language; binary contrasts ('not X. Y.'), negative parallelism " +
    "('not only... but also'), forced triads, dramatic staccato fragments, rhetorical self-Q&A, summary sandwiches, " +
    "generic positive conclusions, chatbot residue, vague attributions and knowledge-cutoff disclaimers. Hard hits " +
    "are direct replacements; soft hits are register-dependent questions. Protect quotations, code blocks, inline " +
    "code, technical/legal uses, measured claims, genuine offers and language natural to the genre.\n\n" +
    "Structure checks (advisory): sentence-length burstiness (CV below 0.55 over 8+ sentences), repeated sentence " +
    "openers (unique ratio < 0.55, one opener > 25% with 4+ uses or 4 consecutive), connective paragraph openers, " +
    "'Every <noun> <verb>' openers, participial -ing tails (>= 15% of 8+ sentences), bold-colon listicles (>= 3; " +
    "ignored for docs), one-line staccato paragraphs (> 60% of 6+; ignored for social), signpost density, " +
    "conclusion codas and long staccato runs. Do not impose a sentence-length target, active voice or short " +
    "paragraphs on prose that is already natural.\n\n" +
    "Preservation: keep numbers, percentages, dates, times, ranges, proper nouns, URLs, emails, code refs, versions, " +
    "references and direct quotations exact; keep causal claims, comparisons, conditions, negations and scope " +
    "qualifiers equivalent. Never invent a person, anecdote, number or quote. Score transformed prose on " +
    "directness, rhythm, concrete verbs, reader trust, human authenticity, density, fact preservation and " +
    "template avoidance (32/40 minimum). Use `cardinal_humanize` with original=<source> to check missing " +
    "constraints and re-scan the draft."
  );
}

export function buildUiGuide(): string {
  return (
    "[Humanization - UI guide] (adapted from heydamir/unslop by Damir Sokolovsky, CC BY 4.0)\n" +
    "What good looks like: one bright element per screen carries color and craft; chrome (nav, buttons, text) " +
    "stays quiet with one tinted neutral ramp and one rare accent; the visual has a clear one-sentence idea and " +
    "belongs to this product; text sits on calm empty space; previews use real product material and plausible data.\n\n" +
    "Direction (write these five lines before editing, derived from the product, never from trends):\n" +
    "- Product: what it does and for whom, one plain sentence.\n" +
    "- Character: two or three concrete words (calm, exact, warm; fast, technical, playful). Never clean, modern, " +
    "sleek, minimal or premium.\n" +
    "- World: the place or material the product belongs to (paper and ink, instruments and night shifts, maps and " +
    "window light) which sets neutral tint, accent and visual.\n" +
    "- Moments: one or two places that get rich color/material/detail.\n" +
    "- Signature: one small consistent detail only this product would have.\n\n" +
    "Fix in nine passes, finishing each across the whole screen before the next: 1) Spacing: 4px grid, same thing " +
    "same size, smaller gaps inside groups than between them, aligned columns, padding by density (compact 16, " +
    "cards 20-24, page 24-32), nav rows 32-36 with 2-4 gap. 2) Color: one tinted neutral ramp, three text roles, " +
    "one accent used rarely at 4.5:1 contrast, semantic colors toned down; remove hue gradients, gradient text, " +
    "glows, colored shadows, radial washes and blobs; borders are 6-10% hairlines; dark depth from surface steps, " +
    "light shadows neutral and small. 3) Icons: one line set (lucide if none), 16 or 18px at 1.5 stroke, text-role " +
    "color, fixed box and 8-10px gap, no emoji, drop decorative icons. 4) Copy: plain specific headlines that could " +
    "only fit this product, no exclamation marks, no greeting headlines, short labels, changes say what they " +
    "compare to, no trailing periods on labels/buttons, no hype words or 'AI-powered', no unverified claims or " +
    "invented data/testimonials, quiet badges. 5) Type: one interface family plus at most one partner, a few sizes, " +
    "weights 400/500 (600 rare), no 700-900 headings, sentence case, no wide tracking on uppercase labels, no " +
    "negative tracking on small text, tabular numerals in one format, no italic. 6) Layout: keep sections/order; " +
    "real app proportions (sidebar 240-280, content fluid capped 1440-1600, not a narrow centered column); hero is " +
    "a real scene with calm space or an asymmetric split, not stacked/centered template; one primary and at most " +
    "one secondary action; quiet nav; compose the first screen as a whole; mobile stacks in reading order, no text " +
    "below 11px. 7) Details: nested radius (inner = outer - padding, min 4; controls 8-10, cards 12-16, panels " +
    "14-20, not everything a pill), quiet mono counts/meta, keycaps for shortcuts, charts on muted grid with one " +
    "accent and a clear hierarchy, stat cards are label + figure + change (no mini charts), varied card " +
    "sizes/rhythm, hover/focus states inside the palette, flat simple logo, signature detail used where it " +
    "belongs. 8) Visuals: remove glossy orbs/blobs/nebulas/cubes/holograms/robots/brains; dashboards rarely need " +
    "images — use the product itself or code-built previews; landing heroes get a scene from the world or a product " +
    "preview; write the image prompt as one plain sentence, show prompt/model/size and ask before any paid " +
    "generation; match image edges to the page background. 9) Motion: remove unexplained loops (pulse, ping, " +
    "shimmer, breathing, bounce), transition-all, hover:scale, parallax and scroll animation; keep feedback that " +
    "explains (hover color/surface, tiny press scale, menu fade/rise, number tween); animate only color, " +
    "background, border, opacity and transform; one ease-out curve (cubic-bezier(0.22, 1, 0.36, 1)), 120-180ms " +
    "feedback, 160-220ms popovers, 300-500ms entrances, 40-60ms stagger, 6-12px rise, 0.97-0.98 press.\n\n" +
    "RTL: set dir=\"rtl\" and lang, use logical properties (ms/me/ps/pe/start/end/text-start), mirror layout and " +
    "directional icons only, isolate mixed Latin/numbers with <bdi>, one digit system, zero tracking on Arabic, " +
    "line-height 1.6-1.8 body / 1.3-1.4 headings, Arabic punctuation and locale formatting. CJK: set lang, load a " +
    "family drawn for the script, no italic, weights 400/500/700, line-height 1.5-1.7, respect script line " +
    "breaking.\n\n" +
    "Do not: rename the product, change features/content/section order, replace removed decoration with another " +
    "trend (glass, grain, noise, neon, bento), invent features/claims/data, use a fake before, or give every " +
    "product the same look. Template check: if swapping the product name still fits, push the direction harder in " +
    "copy, visual and signature detail. Use `cardinal_humanize` with mode=\"audit\", medium=\"ui\" on the edited " +
    "source to check the signs again."
  );
}

export function buildMediaGuide(preset: unknown = DEFAULT_VOICE): string {
  const voice = normalizeVoice(preset);
  return (
    "[Humanization - Media guide] (voicing, audio, video and compositing; writing/UI passes adapt " +
    "theclaymethod/unslop, MIT and heydamir/unslop by Damir Sokolovsky, CC BY 4.0)\n" +
    "What good looks like: one clear idea carried by picture and sound; footage, voices, sounds and " +
    "graphics belong to this project rather than a template; every cut, transition, graphic and sound " +
    "cue has a reason; dialogue and voice stay intelligible over music; picture, audio, captions and " +
    "graphics agree on timing and story; use real material and claims, never placeholder or invented " +
    "assets.\n\n" +
    "Direction (write these before touching assets, derived from the brief): Audience & platform " +
    "(where it plays, aspect ratio, duration, loudness and format targets); Story (one-sentence goal " +
    "and feeling); Character (two or three concrete words, never generic 'modern', 'cinematic' or " +
    "'premium'); World (real setting, material, palette and sound texture); Moments (one or two beats " +
    "that earn emphasis, color, music or motion); Signature (one recurring detail — type, transition, " +
    "sound motif or grade — tied to the subject).\n\n" +
    "Order of work: 1) Probe and inventory every input (streams, codecs, duration, frame rate, " +
    "resolution, sample rate, channels, loudness, timecode, fonts and missing assets); 2) script, " +
    "storyboard, shot list or beat sheet and asset list; 3) assemble the picture/edit in order with " +
    "the strongest opening and a motivated ending; 4) record or generate voice and sound, then edit " +
    "dialogue, music, sfx and room tone into a balanced mix; 5) build motion graphics, titles, " +
    "compositing and VFX; 6) grade picture and audio consistently; 7) add captions, titles and " +
    "export; 8) verify the actual output and deliver renders plus project/stems.\n\n" +
    `Voicing (preset used for scripts: ${voicePresetSummary(voice)}): write for the ear — short ` +
    "spoken sentences, natural contractions, one idea per sentence, no AI filler, buzzwords, forced " +
    "triads, greeting headlines or corporate warmth. Mark pronunciation for names, acronyms, numbers " +
    "and foreign terms; mark pauses, emphasis, pace and tone where they matter. Pick a voice that fits " +
    "the story and test a short sample before a full read; vary pacing and emphasis so takes do not " +
    "sound monotone, keep breaths natural and cuts seamless, and label takes. Never clone a voice, " +
    "imitate a real person or use a paid voice/asset service without permission; check rights and " +
    "consent. Keep names, numbers, claims and quotations exact.\n\n" +
    "Audio: capture or source the cleanest track you can and fix noise at the source before " +
    "processing; use gentle high-pass, de-noise and de-essing and avoid watery artifacts. Work at " +
    "48 kHz (24-bit masters for video; keep higher source rates when given). Build a hierarchy: " +
    "dialogue/voice first, then key sfx, then music and ambience; duck music under speech, use short " +
    "fades to avoid clicks and abrupt cuts, and keep room tone continuous. Target platform loudness " +
    "(about -14 LUFS integrated stereo for web/video, -16 LUFS for mono/podcast, -23 LUFS for " +
    "broadcast) with true peak at or below -1 dBTP and no clipping; check consistent level across " +
    "scenes, stereo balance, phase and audio/video sync. Keep stems and original audio.\n\n" +
    "Video and edit: check source frame rate, resolution, color space and timecode, then keep one " +
    "consistent timeline format; cut on action and motivation, use J/L cuts to smooth dialogue, and " +
    "vary shot length with the story instead of frantic cutting or dead air. Respect continuity, " +
    "eye-line, screen direction, 180-degree rule and platform safe areas for 16:9, 9:16 and 1:1; keep " +
    "captions readable, in sync and inside safe margins. Use transitions only when they express a cut " +
    "in time, place or tone; avoid whoosh/glitch libraries and decorative loops. Export the right " +
    "codec, bitrate, pixel format and audio track (typically H.264/H.265 yuv420p with AAC 48 kHz) and " +
    "probe the file before delivery.\n\n" +
    "Compositing and motion graphics: keep layers named, precomps small and projects " +
    "non-destructive; match plate resolution, frame rate, color space, grain and lens character; key " +
    "and track with clean edges and check motion blur, hold frames and roto over moving backgrounds. " +
    "Match light direction, shadow softness, color temperature and grain so elements sit in the " +
    "plate; animate with one consistent easing language (ease-out for arrivals, holds on readable " +
    "frames, 120-180 ms UI-like feedback, motivated 300-500 ms entrances, 40-60 ms stagger) and only " +
    "when motion explains a change. Use one type family, clear hierarchy, tabular numerals for " +
    "changing data and safe margins for titles/lower thirds; avoid gradient glows, neon grids, " +
    "floating particles, chrome blobs, generic tech HUDs and template motion. Render passes/previews " +
    "where useful and check alpha edges and color.\n\n" +
    "Do not: invent footage, voices, testimonials, data or claims; hide bad audio under loud music; " +
    "use unmotivated whip-pan/zoom/glitch/loop transitions; slap generic cinematic teal-orange " +
    "grades or huge all-caps titles on everything; overwrite originals; or claim a render succeeded " +
    "without probing and reviewing the actual file. Use `cardinal_humanize` with mode=\"guide\", " +
    "medium=\"media\" for this checklist, and audit scripts/overlay UI with medium=\"writing\" or " +
    "\"ui\"."
  );
}

// ---------------------------------------------------------------------------
// Formatting and tool entrypoint
// ---------------------------------------------------------------------------

function formatPreservation(preservation: PreservationResult): string {
  if (preservation.missing.length === 0) {
    return `Preservation: ${preservation.kept}/${preservation.checked} constraints kept.`;
  }
  const lines = [
    `Preservation: ${preservation.kept}/${preservation.checked} constraints kept. Missing from the draft:`,
  ];
  for (const item of preservation.missing.slice(0, 20)) {
    lines.push(`- ${item.type}: "${item.value}"`);
  }
  if (preservation.missing.length > 20) {
    lines.push(`- ... ${preservation.missing.length - 20} more missing constraint(s).`);
  }
  return lines.join("\n");
}

export function formatWritingAudit(audit: WritingAudit, options: { path?: string } = {}): string {
  const counts = audit.counts;
  const lines: string[] = [];
  let header = "[Humanization] Writing audit";
  if (options.path) header += ` for ${options.path}`;
  header += ` — ${counts.total} finding(s) (${counts.hard} hard, ${counts.soft} soft)`;
  lines.push(header);
  if (audit.non_english) {
    lines.push("- Text does not look English; the English phrase/structure scanners were skipped.");
    if (audit.preservation) lines.push(formatPreservation(audit.preservation));
    return lines.join("\n");
  }
  if (audit.findings.length === 0) lines.push("- No phrase-level AI tells found.");
  for (const item of audit.findings.slice(0, 40)) {
    lines.push(
      `- [${item.severity}] ${item.category} line ${item.line}: "${item.evidence}"` +
        (item.suggestion ? ` — ${item.suggestion}` : ""),
    );
  }
  if (audit.findings.length > 40) {
    lines.push(`- ... ${audit.findings.length - 40} more finding(s) omitted.`);
  }
  if (audit.flags.length > 0) {
    lines.push("Structure flags:");
    for (const flag of audit.flags) {
      lines.push(
        `- ${flag.metric}=${flag.value} (${flag.threshold}): ${flag.detail} ${flag.suggestion}`,
      );
    }
  }
  const metricKeys = [
    "sentence_count",
    "word_count",
    "sentence_burstiness",
    "sentence_mean_len",
    "max_staccato_run",
    "triad_density",
    "em_dash_per_1k",
    "top_opener_share",
    "participial_closer_share",
  ];
  const metricParts = metricKeys
    .filter((key) => key in audit.metrics)
    .map((key) => `${key}=${audit.metrics[key]}`);
  if (metricParts.length > 0) lines.push(`Metrics: ${metricParts.join(", ")}`);
  if (audit.preservation) lines.push(formatPreservation(audit.preservation));
  lines.push(
    "Next: edit only confirmed spans; keep code, quotations, names, numbers, dates, URLs and required negations/scope " +
      "exact; treat soft findings as register-dependent questions.",
  );
  return lines.join("\n");
}

export function formatUiAudit(audit: UiAudit): string {
  const lines: string[] = [];
  lines.push(
    `[Humanization] UI audit${audit.path ? ` for ${audit.path}` : ""} — ${audit.counts.total} finding(s) ` +
      `(${audit.counts.hard} hard, ${audit.counts.soft} soft)`,
  );
  if (audit.findings.length === 0) {
    lines.push("- No common UI slop signs found. Check direction, template fit and visual truth manually.");
  }
  for (const item of audit.findings.slice(0, 50)) {
    lines.push(`- [${item.severity}] ${item.category} line ${item.line}: "${item.evidence}" — ${item.fix}`);
  }
  if (audit.findings.length > 50) {
    lines.push(`- ... ${audit.findings.length - 50} more finding(s) omitted.`);
  }
  if (audit.findings.length > 0) {
    lines.push(
      'Next: derive the five-line direction (Product, Character, World, Moments, Signature), then fix in pass order: ' +
        'spacing, color, icons, copy, type, layout, details, visuals, motion. Keep real content, brand and data; ' +
        'never invent claims. Use mode="guide" for the full checklist and tokens.',
    );
  }
  return lines.join("\n");
}

export interface HumanizeRequestOptions {
  taskType?: string | null;
  voice?: unknown;
  readFile?: (path: string) => Promise<string>;
}

export async function humanizeRequest(
  payload: Record<string, unknown>,
  options: HumanizeRequestOptions = {},
): Promise<string> {
  const mode = String(payload.mode ?? "audit").trim().toLowerCase();
  let medium = String(payload.medium ?? "auto").trim().toLowerCase();
  const preset = normalizeVoice(payload.preset ?? options.voice ?? DEFAULT_VOICE);

  if (mode === "guide" || mode === "rules" || mode === "checklist") {
    if (medium === "auto") {
      medium =
        options.taskType === "documentation" || options.taskType === "document-review"
          ? "writing"
          : options.taskType === "code" || options.taskType === "code-review"
            ? "ui"
            : options.taskType === "media"
              ? "media"
              : "writing";
    }
    if (medium === "ui") return buildUiGuide();
    if (medium === "media") return buildMediaGuide(preset);
    if (medium === "writing") return buildWritingGuide(preset);
    return '[Humanization] Unknown medium. Use "writing", "ui" or "media".';
  }
  if (!["audit", "scan", "check"].includes(mode)) {
    return '[Humanization] Unknown mode. Use "audit" or "guide".';
  }

  let text = typeof payload.text === "string" ? payload.text : "";
  const path = String(payload.path ?? "").trim();
  if (!text.trim()) {
    if (!path) return "[Humanization] Pass the text to audit in `text`, or a workspace path in `path`.";
    if (!options.readFile) return "[Humanization] File reading is unavailable; pass the text in `text`.";
    try {
      text = await options.readFile(path);
    } catch (error) {
      return `[Humanization] Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (text.length > MAX_AUDIT_CHARS) text = text.slice(0, MAX_AUDIT_CHARS);

  const requestedMedium = medium;
  if (medium === "auto") {
    if (/\.(?:html?|css|scss|sass|jsx|tsx|vue|svelte|astro)$/i.test(path)) medium = "ui";
    else if (/\.(?:md|mdx|txt|rst|adoc|org)$/i.test(path)) medium = "writing";
    else medium = isUiSource(text) ? "ui" : "writing";
  } else if (medium === "media") {
    medium =
      /\.(?:html?|css|scss|sass|jsx|tsx|vue|svelte|astro)$/i.test(path) || isUiSource(text)
        ? "ui"
        : "writing";
  }
  if (medium !== "ui" && medium !== "writing") {
    return '[Humanization] Unknown medium. Use "writing", "ui" or "media".';
  }
  let result: string;
  if (medium === "ui") {
    result = formatUiAudit(auditUi(text, { path }));
  } else {
    const defaultGenre =
      /\.(?:md|mdx|rst|adoc)$/i.test(path) || options.taskType === "documentation" ? "docs" : "prose";
    const genre = String(payload.genre ?? defaultGenre).trim().toLowerCase();
    const original = typeof payload.original === "string" ? payload.original : undefined;
    const includeQuoted = Boolean(payload.include_quoted ?? payload.includeQuoted);
    const audit = auditWriting(text, { original, genre, includeQuoted });
    result = formatWritingAudit(audit, { path });
  }
  if (requestedMedium === "media") {
    result +=
      '\nMedia next: check pronunciation, pacing, loudness and sync, probe the actual export and ' +
      'use mode="guide", medium="media" for the full voicing/audio/video/compositing checklist.';
  }
  return result;
}
