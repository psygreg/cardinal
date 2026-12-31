"""Deterministic humanization audits and guidance for agent output.

Writing/voicing rules and phrase/structure scanning adapt
https://github.com/theclaymethod/unslop (MIT). UI design signs, direction and
pass order adapt https://github.com/heydamir/unslop by Damir Sokolovsky
(CC BY 4.0). The media guide extends both to voicing, audio, video and
compositing work. Everything here is stdlib-only and fail-open: audits report
findings and never modify the scanned text or project files.
"""

from __future__ import annotations

import math
import re
from collections import Counter
from typing import Any, Callable, Mapping, Sequence

HUMANIZE_TOOL = "cardinal_humanize"
VOICE_PRESETS = ("crisp", "warm", "expert", "story")
DEFAULT_VOICE = "crisp"
MAX_AUDIT_CHARS = 200_000

_UI_CUES = re.compile(
    r"\b(?:ui|ux|front-?end|web\s*page|landing(?:\s+page)?|hero|dashboard|component|"
    r"react|next\.?js|vue|svelte|tailwind|css|scss|sass|html|jsx|tsx|stylesheet|"
    r"layout|button|modal|sidebar|dialog|drawer|chart|theme|palette|typography|"
    r"design|redesign|polish(?:ing)?|unslop|responsive|mobile\s+view)\b|"
    r"\.(?:html?|css|scss|jsx|tsx|vue|svelte)\b",
    re.IGNORECASE,
)
_WRITING_CUES = re.compile(
    r"\b(?:write|rewrite|draft|edit|humani[sz]e|unslop|prose|copy|wording|tone|"
    r"voice|email|article|post|blog|essay|report|summary|document|documentation|"
    r"readme|guide|proofread|grammar|clarify)\b",
    re.IGNORECASE,
)
_MEDIA_CUES = re.compile(
    r"\b(?:voice-?over|voicing|voiceover|narration|dubbing|tts|audio|sound\s*design|"
    r"mix(?:ing)?|master(?:ing)?|loudness|podcast|video|footage|timeline|reel|"
    r"compositing|composite|vfx|visual\s*effects|motion\s*graphics|video\s*graphics|"
    r"post[- ]?production|colou?r\s*grad(?:e|ing)|keying|after\s*effects|premiere|"
    r"davinci|final\s*cut|blender|ffmpeg|subtitles?|captions?|lower\s*third)\b|"
    r"\.(?:mp3|wav|flac|aac|m4a|ogg|mp4|mov|mkv|webm|avi|mxf|aep|prproj|drp|blend|exr)\b",
    re.IGNORECASE,
)
_MEDIA_NOTE_ACTION = re.compile(
    r"\b(?:record|dub|narrat\w*|synthesi[sz]e|mix(?:ing)?|master(?:ing)?|render(?:ing)?|"
    r"export(?:ing)?|encode|transcode|compositing|composite|keying|animat\w*|"
    r"colou?r\s*grad\w*|edit(?:ing)?\s+(?:the\s+)?(?:video|audio|clip|footage|track|mix|reel|sequence|timeline)|"
    r"cut\s+(?:the\s+)?(?:video|clip|footage|reel)|"
    r"add\s+(?:captions?|subtitles?|music|voice|sfx|sound|transitions?|titles)|"
    r"voiceover\s+script|write\s+(?:a\s+)?(?:video|voiceover|narration|podcast|audio)(?:\s+script)?|"
    r"draft\s+(?:a\s+)?(?:video|voiceover|narration|podcast|audio))\b",
    re.IGNORECASE,
)


# ---------------------------------------------------------------------------
# Voice presets and task notes
# ---------------------------------------------------------------------------

VOICE_PRESET_GUIDES: dict[str, str] = {
    "crisp": (
        "Direct and economical while keeping the source register. Concrete where the source "
        "supplies concrete facts; varied rhythm without telegraphic fragments or a repeated "
        "template; confident only to the degree the source supports. Remove formulaic openers, "
        "replace inflated abstractions with the source's concrete fact, prefer plain verbs. "
        "Never impose a sentence-length target, active voice or short paragraphs on natural "
        "prose, and reject a rewrite that adds a comparison, judgment, promise, causal claim or "
        "personality the source did not contain."
    ),
    "warm": (
        "Friendly, approachable, clear but not cold. Conversational without being casual; light "
        "contractions; occasional 'you' when helpful; a soft landing with a useful next step; at "
        "most one concrete example. No forced intimacy ('Hey friend!'), no exclamation stacks, "
        "no 'Let's dive in' or 'I hope this helps', and no invented anecdote or fact."
    ),
    "expert": (
        "Confident without arrogance and authoritative only where evidence exists. Assertion, "
        "then evidence, then implication; specific contexts, names and quantified claims; "
        "acknowledge at least one real limit or edge case. Never perform credentials ('in my "
        "extensive experience', 'trust me', 'the data clearly shows' without data) and never "
        "hedge every claim."
    ),
    "story": (
        "Narrative flow with one story and one point. Concrete sensory details, present-tense "
        "scenes, dialogue when possible, and an ending that lands on an image or moment rather "
        "than explaining the moral. Don't announce 'here's a story', stack examples or end with "
        "'and that's when I learned'."
    ),
}


def normalize_voice(value: Any, default: str = DEFAULT_VOICE) -> str:
    text = str(value or "").strip().lower()
    return text if text in VOICE_PRESET_GUIDES else default


def voice_preset_summary(voice: Any = DEFAULT_VOICE) -> str:
    name = normalize_voice(voice)
    return f"Voice preset {name}: {VOICE_PRESET_GUIDES[name]}"


def humanization_note_for(
    task_type: str | None,
    prompt: str = "",
    voice: Any = DEFAULT_VOICE,
) -> str:
    """Task-type-aware humanization addendum injected next to the workflow note."""
    task = str(task_type or "general").strip().lower()
    text = str(prompt or "")
    preset = normalize_voice(voice)
    if task == "media" or (
        task in {"general", "information"}
        and _MEDIA_CUES.search(text)
        and (_MEDIA_NOTE_ACTION.search(text) or not _WRITING_CUES.search(text))
    ):
        return (
            "[Humanization - Media]\n"
            "Treat voicing, audio, video and compositing work as careful post-production, not template "
            "generation. Start by calling `cardinal_humanize` with mode=\"guide\", medium=\"media\" for "
            "the voicing/audio/video/compositing checklist and QC targets. For a voiceover, narration or "
            f"podcast script, write for the ear with the configured voice preset "
            f"({voice_preset_summary(preset)}), test names and terms aloud or with the voice engine, and "
            "audit the script with mode=\"audit\", medium=\"writing\" (pass original=<source> when "
            "revising). For motion graphics, titles or overlay UI source, audit with medium=\"ui\" to catch "
            "gradient, glow, emoji, type and motion slop. Keep real footage, voices, names, numbers, "
            "pronunciation and claims exact; never invent footage, voices, testimonials or data, and ask "
            "before paid generation or voice cloning. Keep cuts and transitions motivated, use one motion "
            "and easing language, clean audio at the source, and verify loudness (about -14 LUFS web, -16 "
            "LUFS podcast, -23 LUFS broadcast; true peak at or below -1 dBTP), sync, captions and export "
            "specs. Preserve originals, work non-destructively, and probe the actual render before "
            "claiming success."
        )
    if task in {"documentation", "document-review"} or (
        task in {"general", "information"} and _WRITING_CUES.search(text)
    ):
        if task == "document-review":
            return (
                "[Humanization - Writing audit]\n"
                "Audit prose without rewriting it unless asked. Start with a deterministic pass: "
                "call `cardinal_humanize` with mode=\"audit\", medium=\"writing\" on the document "
                "text (and pass original=<source> when comparing a rewrite). Report each issue "
                "with its exact span, category, severity and contextual reason; separate objective "
                "defects from soft register-dependent judgment calls; protect quotations, code, "
                "technical/legal wording, negations, conditions and scope. Confirm scanner hits "
                "against the source, check fact preservation (numbers, dates, names, URLs, quotes) "
                "and do not change anything unless the user asks."
            )
        return (
            f"[Humanization - Writing]\n"
            f"Write like a careful human editor, not a template ({voice_preset_summary(preset)}). "
            "Lead with what the reader needs, use plain specific wording and simple verbs, vary "
            "sentence rhythm, and use lists only for real steps or comparisons. Cut throat-clearing "
            "openers, filler, buzzwords, forced triads, binary contrasts, staccato fragments, stacked "
            "hedges, significance inflation, promotional language, vague attribution, generic "
            "conclusions and chatbot residue. Keep code blocks, commands, paths, links, names, dates, "
            "numbers, quotations and warnings exact; never trade accuracy or a needed next step for "
            "style. After rewriting existing text, call `cardinal_humanize` with mode=\"audit\", "
            "medium=\"writing\", text=<draft> and original=<source> to catch deterministic tells and "
            "missing facts."
        )
    if task in {"code", "code-review", "general"} and _UI_CUES.search(text):
        return (
            "[Humanization - UI design]\n"
            "When the task touches a user interface (HTML/CSS/JSX/Tailwind, components, dashboards "
            "or landing pages), unslop it before declaring it done. Audit the slop signs first and "
            "set a direction from the product itself: Product, Character, World, Moments and "
            "Signature (never 'clean', 'modern', 'sleek', 'minimal' or 'premium'). Keep the "
            "product's features, content, section order, real brand and real data; never invent "
            "features, claims, testimonials or fake numbers. Fix in pass order: spacing (4px grid, "
            "one rhythm), color (tinted neutral ramp, three text roles, one rare accent at 4.5:1; "
            "no hue gradients, gradient text, glows or blobs), icons (one line set, 16/18px, 1.5 "
            "stroke; no emoji), copy (plain and specific, no exclamation marks or greeting "
            "headlines, short labels, no hype), type (two or three weights, sentence case, "
            "tabular numerals, no italic), layout (real app proportions, one primary plus at most "
            "one secondary action, real hero visual or product preview), details (nested radii, "
            "quiet hairlines, real charts), visuals (show the product; no glossy orbs, blobs or "
            "stock AI imagery) and motion (one easing curve; no looping animation, transition-all, "
            "hover:scale or parallax). Call `cardinal_humanize` with mode=\"audit\", medium=\"ui\" "
            "on edited UI source, or mode=\"guide\", medium=\"ui\" for the full checklist and tokens."
        )
    return ""


# ---------------------------------------------------------------------------
# Writing scanner data
# ---------------------------------------------------------------------------

# (phrase, category, severity, suggestion)
_PHRASES: tuple[tuple[str, str, str, str], ...] = (
    # Throat-clearing openers
    ("here's the thing", "throat_clearing", "hard", "Cut the setup; start with the point."),
    ("the uncomfortable truth is", "throat_clearing", "hard", "State the fact directly."),
    ("it turns out that", "throat_clearing", "soft", "Cut the opener; state the fact."),
    ("it turns out", "throat_clearing", "soft", "Cut the opener; state the fact."),
    ("let me be clear", "throat_clearing", "hard", "Just state it."),
    ("the truth is", "throat_clearing", "hard", "State the fact directly."),
    ("i'm going to be honest", "throat_clearing", "hard", "Cut the framing; state the point."),
    ("i'll say it again", "throat_clearing", "hard", "Say it once."),
    ("can we talk about", "throat_clearing", "hard", "Start with the point."),
    ("here's what i find interesting", "throat_clearing", "hard", "Show the interesting fact directly."),
    ("here's the problem though", "throat_clearing", "hard", "State the problem."),
    ("let's be real", "throat_clearing", "hard", "Cut the performative opener."),
    ("here's the deal", "throat_clearing", "hard", "Cut the opener; state the deal."),
    ("here's what nobody tells you", "throat_clearing", "hard", "State the point without clickbait."),
    ("it's no secret that", "throat_clearing", "hard", "State it directly."),
    ("here's why", "throat_clearing", "soft", "Make the point; cut the announcement."),
    ("let's dive in", "throat_clearing", "hard", "Delete the workshop filler."),
    ("let's unpack", "throat_clearing", "hard", "Explain directly."),
    ("let's explore", "throat_clearing", "hard", "Explain directly."),
    ("let's examine", "throat_clearing", "hard", "Explain directly."),
    ("let's break this down", "throat_clearing", "hard", "Explain directly."),
    ("let's take a look", "throat_clearing", "hard", "Explain directly."),
    ("this is where it gets interesting", "throat_clearing", "hard", "Cut the delay."),
    ("it's worth noting", "filler", "soft", "Just note it."),
    ("it is worth noting", "filler", "soft", "Just note it."),
    ("it is important to note", "filler", "hard", "Cut the phrase and state the fact."),
    ("it's important to note", "filler", "hard", "Cut the phrase and state the fact."),
    ("it's worth mentioning", "filler", "soft", "Just mention it."),
    # Emphasis crutches and performative emphasis
    ("let that sink in", "emphasis_crutch", "hard", "Trust the content."),
    ("make no mistake", "emphasis_crutch", "hard", "Cut the dramatic positioning."),
    ("read that again", "emphasis_crutch", "hard", "Cut the condescending directive."),
    ("this cannot be overstated", "emphasis_crutch", "hard", "State the fact plainly."),
    ("why this matters", "emphasis_crutch", "soft", "Make the point; cut the meta framing."),
    ("the stakes are real", "emphasis_crutch", "soft", "Name the concrete consequence."),
    ("the struggle is real", "emphasis_crutch", "soft", "Name the concrete consequence."),
    ("trust me", "performative", "hard", "Show the evidence instead."),
    ("believe me", "performative", "hard", "Show the evidence instead."),
    ("buckle up", "performative", "hard", "Cut the hype."),
    ("it's a no-brainer", "performative", "hard", "Show the reasoning."),
    ("food for thought", "performative", "soft", "Make the point directly."),
    ("the elephant in the room", "performative", "soft", "Name the issue plainly."),
    ("it begs the question", "performative", "soft", "Ask the question or state the consequence."),
    ("here's what i mean", "meta_commentary", "hard", "Cut the scaffolding."),
    ("let me explain", "meta_commentary", "hard", "Just explain."),
    ("to put it simply", "meta_commentary", "hard", "Just put it simply."),
    ("in other words", "meta_commentary", "soft", "Say it right the first time."),
    ("if you think about it", "meta_commentary", "hard", "Cut the condescending setup."),
    ("as i mentioned", "meta_commentary", "soft", "Cut the redundant reference."),
    ("pro tip", "meta_commentary", "soft", "Cut the performative authority."),
    ("hot take", "meta_commentary", "soft", "Cut the performative casualness."),
    ("unpopular opinion", "meta_commentary", "soft", "State the claim directly."),
    ("plot twist:", "meta_commentary", "hard", "State the point without theater."),
    ("spoiler alert", "meta_commentary", "hard", "Cut the framing."),
    ("hint:", "meta_commentary", "soft", "Give the information directly."),
    # Filler and business jargon
    ("at its core", "filler", "hard", "Cut the phrase."),
    ("in today's", "filler", "soft", "Cut the date framing; state the point."),
    ("in a world where", "filler", "hard", "Cut the framing."),
    ("in an era of", "filler", "hard", "Cut the framing."),
    ("at the end of the day", "filler", "hard", "Cut the phrase."),
    ("when it comes to", "filler", "soft", "Use 'for' or cut it."),
    ("the reality is", "filler", "soft", "State the reality directly."),
    ("in terms of", "filler", "soft", "Use 'for' or rephrase."),
    ("with that said", "filler", "hard", "Cut the transition."),
    ("that being said", "filler", "hard", "Cut the transition."),
    ("all things considered", "filler", "hard", "Cut the phrase."),
    ("by and large", "filler", "soft", "Cut the hedge."),
    ("for the most part", "filler", "soft", "Cut the hedge."),
    ("to be fair", "filler", "soft", "State the point directly."),
    ("to be honest", "filler", "soft", "Cut the implication of prior dishonesty."),
    ("needless to say", "filler", "hard", "Then don't say the framing."),
    ("it goes without saying", "filler", "hard", "Then don't say the framing."),
    ("the bottom line", "filler", "soft", "State the point."),
    ("the key takeaway", "filler", "soft", "State the point."),
    ("it's clear that", "filler", "soft", "Just state it."),
    ("it is clear that", "filler", "soft", "Just state it."),
    ("what's clear is", "filler", "soft", "Just state it."),
    ("in order to", "filler", "soft", "Use 'to'."),
    ("due to the fact that", "filler", "soft", "Use 'because'."),
    ("has the ability to", "filler", "soft", "Use 'can'."),
    ("at this point in time", "filler", "soft", "Use 'now'."),
    ("in the event that", "filler", "soft", "Use 'if'."),
    ("prior to", "filler", "soft", "Use 'before'."),
    ("subsequent to", "filler", "soft", "Use 'after'."),
    ("the vast majority of", "filler", "soft", "Use 'most'."),
    ("a large number of", "filler", "soft", "Use 'many'."),
    ("the fact that", "filler", "soft", "Cut and restructure."),
    ("navigate the complexities", "jargon", "hard", "Handling the specifics."),
    ("navigate uncertainty", "jargon", "hard", "Handle uncertainty."),
    ("navigate the landscape", "jargon", "hard", "Handle the situation."),
    ("lean into", "jargon", "soft", "Accept, embrace or commit to."),
    ("moving forward", "jargon", "soft", "Next, from now."),
    ("circle back", "jargon", "soft", "Return to or follow up."),
    ("touch base", "jargon", "soft", "Talk or check in."),
    ("on the same page", "jargon", "soft", "Aligned or agreed."),
    ("low-hanging fruit", "jargon", "soft", "Easy wins or quick fixes."),
    ("best-in-class", "jargon", "hard", "Leading or top-tier."),
    ("cutting-edge", "jargon", "hard", "Modern, advanced or specific."),
    ("deep dive", "jargon", "soft", "Analysis or examination."),
    ("delve into", "jargon", "hard", "Examine or explain."),
    ("delve deeper", "jargon", "hard", "Examine further."),
    ("double down", "jargon", "soft", "Commit or reinforce."),
    ("level up", "jargon", "soft", "Improve or advance."),
    ("game-changer", "jargon", "hard", "State the concrete effect."),
    ("game changer", "jargon", "hard", "State the concrete effect."),
    ("synergy", "jargon", "hard", "Cooperation or collaboration."),
    ("ecosystem", "jargon", "soft", "Environment or system."),
    ("stakeholder", "jargon", "soft", "Name the people involved."),
    ("value-add", "jargon", "soft", "Benefit or contribution."),
    ("thought leader", "jargon", "soft", "Expert or specialist."),
    ("actionable", "jargon", "soft", "Practical or concrete."),
    ("scalable", "jargon", "soft", "Expandable or say the actual scale."),
    ("streamline", "jargon", "soft", "Simplify or say what got shorter."),
    ("leverage", "jargon", "soft", "Use."),
    ("utilize", "jargon", "soft", "Use."),
    ("facilitate", "jargon", "soft", "Help or enable."),
    ("spearhead", "jargon", "soft", "Lead or start."),
    ("bolster", "jargon", "soft", "Support or strengthen."),
    ("harness", "jargon", "soft", "Use or apply."),
    ("foster", "jargon", "soft", "Build, encourage or create."),
    ("robust", "jargon", "soft", "Strong, solid or thorough."),
    ("comprehensive", "jargon", "soft", "Full, complete or thorough."),
    ("multifaceted", "jargon", "soft", "Complex or varied."),
    ("myriad", "jargon", "soft", "Many."),
    ("plethora", "jargon", "soft", "Many or plenty."),
    # Significance inflation, promotional language, copula avoidance
    ("stands as a testament", "significance_inflation", "hard", "State the concrete fact."),
    ("serves as a testament", "significance_inflation", "hard", "State the concrete fact."),
    ("a testament to", "significance_inflation", "hard", "State the evidence."),
    ("leaves an indelible mark", "significance_inflation", "hard", "Cut the claim or give evidence."),
    ("pivotal moment", "significance_inflation", "hard", "Say what changed."),
    ("cornerstone of", "significance_inflation", "soft", "Name the concrete role."),
    ("underscore the importance", "significance_inflation", "hard", "State the concrete effect."),
    ("underscores the importance", "significance_inflation", "hard", "State the concrete effect."),
    ("plays a crucial role", "significance_inflation", "soft", "State the specific effect."),
    ("plays a pivotal role", "significance_inflation", "soft", "State the specific effect."),
    ("rich cultural heritage", "promotional", "hard", "Describe the actual history or place."),
    ("hidden gem", "promotional", "hard", "Name what is good and specific."),
    ("must-visit", "promotional", "hard", "Make a concrete recommendation."),
    ("world-class", "promotional", "hard", "State the concrete quality."),
    ("state-of-the-art", "promotional", "soft", "State the measured capability."),
    ("breathtaking", "promotional", "hard", "Name what is there."),
    ("vibrant", "promotional", "soft", "Describe the specific activity."),
    ("nestled in", "promotional", "soft", "Give the location plainly."),
    ("boasts", "promotional", "soft", "Use 'has' or describe it."),
    ("serves as a", "copula_avoidance", "soft", "Use 'is' or a direct verb."),
    ("functions as a", "copula_avoidance", "soft", "Use 'is' or a direct verb."),
    ("acts as a", "copula_avoidance", "soft", "Use 'is' or a direct verb."),
    ("constitutes a", "copula_avoidance", "soft", "Use a direct verb."),
    ("represents a vital", "copula_avoidance", "soft", "Name what it does."),
    # AI vocabulary and novelty inflation
    ("treasure trove", "ai_vocabulary", "hard", "Collection or source."),
    ("tapestry", "ai_vocabulary", "hard", "Name the actual mix."),
    ("in today's fast-paced", "novelty_inflation", "hard", "Cut the framing."),
    ("fast-paced world", "novelty_inflation", "hard", "Cut the framing."),
    ("ever-evolving", "novelty_inflation", "hard", "Say what changed."),
    ("rapidly evolving", "novelty_inflation", "soft", "Say what changed."),
    ("revolutionize", "ai_vocabulary", "hard", "Say what it does."),
    ("revolutionise", "ai_vocabulary", "hard", "Say what it does."),
    ("transformative", "ai_vocabulary", "hard", "Say what changed."),
    ("groundbreaking", "ai_vocabulary", "hard", "State the actual novelty."),
    ("seamless", "ai_vocabulary", "hard", "Say what works without friction."),
    ("supercharge", "ai_vocabulary", "hard", "Say what it speeds up."),
    ("unlock", "ai_vocabulary", "soft", "Say what becomes possible."),
    ("ai-powered", "ai_vocabulary", "soft", "Say what the model does."),
    ("dive into", "ai_vocabulary", "soft", "Examine or open."),
    ("shed light", "ai_vocabulary", "soft", "Explain."),
    ("pave the way", "ai_vocabulary", "soft", "Enable or lead to."),
    ("testament", "ai_vocabulary", "soft", "Proof, evidence or state the fact."),
    ("showcase", "ai_vocabulary", "soft", "Show or demonstrate."),
    ("underscore", "ai_vocabulary", "soft", "Show or highlight."),
    ("pivotal", "ai_vocabulary", "soft", "Important or key, or cut."),
    ("crucial", "ai_vocabulary", "soft", "Important or key, or cut."),
    ("garner", "ai_vocabulary", "soft", "Get or earn."),
    ("enhance", "ai_vocabulary", "soft", "Improve or strengthen."),
    ("disrupt", "ai_vocabulary", "soft", "Change or challenge."),
    ("pivot", "ai_vocabulary", "soft", "Change or shift."),
    ("bandwidth", "jargon", "soft", "Capacity or time."),
    # Vague attribution and communication artifacts
    ("experts argue", "vague_attribution", "hard", "Name the experts or cite them."),
    ("experts say", "vague_attribution", "soft", "Name the source."),
    ("analysts predict", "vague_attribution", "hard", "Name the analysts or cite the forecast."),
    ("studies show", "vague_attribution", "soft", "Cite the study."),
    ("research suggests", "vague_attribution", "soft", "Cite the research."),
    ("many believe", "vague_attribution", "soft", "Name who believes it."),
    ("some say", "vague_attribution", "soft", "Name the source."),
    ("it is widely known", "vague_attribution", "soft", "State the evidence."),
    ("great question", "communication_artifact", "hard", "Cut the chatbot flattery."),
    ("i'd be happy to", "communication_artifact", "hard", "Cut the chatbot compliance."),
    ("i hope this helps", "communication_artifact", "hard", "Cut the chatbot sign-off."),
    ("let me know if you need anything else", "communication_artifact", "hard", "Cut the chatbot sign-off."),
    ("as an ai language model", "communication_artifact", "hard", "Delete the boilerplate."),
    ("as of my last", "knowledge_cutoff", "hard", "Delete the cutoff disclaimer."),
    ("my knowledge cutoff", "knowledge_cutoff", "hard", "Delete the cutoff disclaimer."),
    ("i think it's probably fair to say", "hedge_stack", "hard", "State the claim."),
    ("could potentially", "hedge_stack", "soft", "Drop the redundant hedge."),
    ("may possibly", "hedge_stack", "soft", "Drop the redundant hedge."),
    ("might possibly", "hedge_stack", "soft", "Drop the redundant hedge."),
    ("can potentially", "hedge_stack", "soft", "Drop the redundant hedge."),
)

_INTENSIFIERS = (
    "deeply",
    "truly",
    "fundamentally",
    "inherently",
    "literally",
    "inevitably",
    "essentially",
    "incredibly",
    "absolutely",
    "extremely",
    "really",
    "very",
)
_STRUCTURAL_PATTERNS: tuple[tuple[re.Pattern[str], str, str, str], ...] = (
    (
        re.compile(r"\bnot because\b[^.!?\n]{1,120}[.!?]\s*because\b", re.I),
        "binary_contrast",
        "hard",
        "State the reason in one sentence.",
    ),
    (
        re.compile(r"\bfeels like\b[^.!?\n]{1,120}[.!?]\s*it['’]?s actually\b", re.I),
        "binary_contrast",
        "hard",
        "State the diagnosis directly.",
    ),
    (
        re.compile(r"\bnot only\b[^.!?\n]{1,120}\bbut also\b", re.I),
        "negative_parallelism",
        "hard",
        "Use one direct sentence instead of the paired construction.",
    ),
    (
        re.compile(
            r"\b(?:it['’]?s|it is|this is|that['’]?s)\s+not\s+(?:about|just|only)\b[^.!?\n]{1,90}[.!?]\s*(?:it['’]?s|it is|they['’]re|that['’]?s)\b",
            re.I,
        ),
        "negative_parallelism",
        "hard",
        "State the point directly instead of the paired contrast.",
    ),
    (
        re.compile(
            r"\b(?:it['’]?s|it is|this is|that['’]?s|isn['’]?t|is not|wasn['’]?t|was not|aren['’]?t|are not|weren['’]?t|were not)\s+just\b[^.;!?\n]{1,80}[,;—–-]\s*(?:it['’]?s|it (?:is|was)|they['’]?re|that['’]?s)\b",
            re.I,
        ),
        "negative_parallelism",
        "hard",
        "State the contrast directly.",
    ),
    (
        re.compile(r"\b(?:that['’]?s it\.\s+that['’]?s the|that['’]?s the [a-z][\w -]{0,30}\.)", re.I),
        "dramatic_fragmentation",
        "hard",
        "Use a complete sentence.",
    ),
    (
        re.compile(r"(?:^|[.!?]\s+)(?P<finding>(?:full stop|period)\.)", re.I),
        "emphasis_crutch",
        "hard",
        "Cut the one-word emphasis sentence.",
    ),
    (
        re.compile(r"(?:^|[.!?]\s+|(?:\n\s*){2,})(?P<finding>think about it:)", re.I),
        "rhetorical_setup",
        "hard",
        "Cut the condescending setup.",
    ),
    (
        re.compile(r"(?:^|[.!?]\s+)(?P<finding>and that['’]?s okay\.)", re.I),
        "rhetorical_setup",
        "soft",
        "Cut the unnecessary permission.",
    ),
    (
        re.compile(r"(?im)^\s*-\s*\*\*[^*]{1,40}\*\*\s*:"),
        "bold_colon_listicle",
        "soft",
        "Convert repeated bold-label lines to prose or plain bullets.",
    ),
    (
        re.compile(r"\b(?:the real|the actual|the true) (?:problem|issue|reason|question|answer) (?:is|isn['’]?t|was|wasn['’]?t)\b", re.I),
        "throat_clearing",
        "hard",
        "State it directly.",
    ),
    (
        re.compile(r"\b(?:the\s+|that\s+|this\s+)?(?:struggle|stakes|pain|threat|risk|danger|fear|hype|magic|hustle|grind|stress|pressure|burnout|concern|consequences|impact|tension|anxiety|disconnect|divide|need|demand|love|chemistry|connection|mechanic|feels?)\s+(?:is|are|was|were)\s+(?:very\s+|so\s+|all\s+too\s+)?real\b", re.I),
        "emphasis_crutch",
        "soft",
        "State what is actually at stake.",
    ),
    (
        re.compile(r"\b(?:why does this matter|what['’]?s the (?:real )?takeaway|why this matters|so what does (?:this|that) mean)\b[^.!?\n]{0,40}[?:]", re.I),
        "rhetorical_question",
        "soft",
        "Answer directly instead of teeing up a self-Q&A.",
    ),
    (
        re.compile(r"\b(?:could|may|might|can)\s+(?:potentially|possibly)\b", re.I),
        "hedge_stack",
        "soft",
        "Drop the redundant hedge.",
    ),
    (
        re.compile(r"(?im)^\s*(?:but\s+)?what does this mean for\b"),
        "rhetorical_question",
        "soft",
        "State the consequence directly.",
    ),
    (
        re.compile(r"(?i)\bin this (?:article|section|post|guide|chapter|paper),?\s+(?:we|i)\s+(?:will|['’]ll|are going to|shall)\b"),
        "reader_addressing",
        "soft",
        "Start with the point.",
    ),
    (
        re.compile(r"(?im)(?:^|[.!?]\s+)whether you['’]?re (?=[^.!?\n]{0,60}\b(?:a|an|just starting)\s)[^.!?\n]{1,60}\bor\b", re.I),
        "reader_addressing",
        "soft",
        "Cut the audience-flattering opener.",
    ),
    (
        re.compile(r"(?im)^(?:here are|these are|the top)\s+\d+\s+(?:reasons|things|takeaways|lessons|ways)\b"),
        "numbered_list_inflation",
        "soft",
        "List only the points that matter.",
    ),
    (
        re.compile(r"(?i)\b(?:research|studies|data)\s+(?:shows?|finds?|proves?)\b"),
        "vague_attribution",
        "soft",
        "Cite the specific source or data.",
    ),
)


def _phrase_pattern(phrase: str) -> re.Pattern[str]:
    escaped = re.escape(phrase).replace(r"\ ", r"\s+").replace("'", "['’]")
    left = r"(?<![A-Za-z0-9_-])" if phrase[0].isalnum() else ""
    right = r"(?![A-Za-z0-9_-])" if phrase[-1].isalnum() else ""
    return re.compile(left + escaped + right, re.IGNORECASE)


_PHRASE_PATTERNS: tuple[tuple[re.Pattern[str], str, str, str], ...] = tuple(
    (_phrase_pattern(phrase), category, severity, suggestion)
    for phrase, category, severity, suggestion in _PHRASES
) + (
    (
        re.compile(r"(?<![A-Za-z0-9_-])(?:" + "|".join(_INTENSIFIERS) + r")(?![A-Za-z0-9_-])", re.I),
        "intensifier",
        "soft",
        "Cut the intensifier unless it carries measured meaning.",
    ),
)


# ---------------------------------------------------------------------------
# Fact constraints and preservation
# ---------------------------------------------------------------------------

_CONSTRAINT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("currency", re.compile(r"\$[\d,]+\.?\d*[KMBkmb]?(?:\s*(?:million|billion|thousand))?")),
    ("percentage", re.compile(r"\d+\.?\d*%")),
    ("date_iso", re.compile(r"\d{4}-\d{2}-\d{2}")),
    ("date_quarter", re.compile(r"Q[1-4]\s+\d{4}", re.I)),
    (
        "date_natural",
        re.compile(
            r"(?:January|February|March|April|May|June|July|August|September|October|November|December|"
            r"Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}",
            re.I,
        ),
    ),
    ("year", re.compile(r"\b(?:19|20)\d{2}\b")),
    ("time", re.compile(r"\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|UTC|PST|EST|CST|MST|GMT)?", re.I)),
    ("url", re.compile(r"https?://[^\s\)\]>\"']+")),
    ("email", re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}")),
    ("code", re.compile(r"`[^`]+`")),
    ("quote", re.compile(r"[\"“][^\"“”]{10,}[\"”]")),
    (
        "reference",
        re.compile(
            r"\b(?:Sections?|Sec\.|§|Articles?|Clauses?|Paragraphs?|Para\.|Figures?|Fig\.|Tables?|"
            r"Appendix|Appendices|Schedule|Exhibit|Equations?|Eq\.|Chapters?|Rules?|Items?)\s+"
            r"\d+[A-Za-z]?(?:\([a-z0-9]+\))?(?:[.\-]\d+)*",
            re.I,
        ),
    ),
    ("version", re.compile(r"v?\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9]+)?")),
    ("and_or", re.compile(r"\band/or\b", re.I)),
    ("measurement", re.compile(r"\d+\.?\d*\s*(?:ms|s|sec|min|hr|hour|day|week|month|year|KB|MB|GB|TB|kg|g|lb|oz|m|km|mi|ft|in|cm|mm|px|°C|°F)\b", re.I)),
    ("range", re.compile(r"\d+\.?\d*\s*[-–]\s*\d+\.?\d*(?:\s*(?:K|M|B|%|years?|months?|days?))?", re.I)),
    ("count", re.compile(r"\b\d+(?:,\d{3})*\s+(?:users?|customers?|employees?|companies?|teams?|people|engineers?|developers?|items?|products?|orders?|transactions?|requests?|queries?|rows?|records?)\b", re.I)),
    ("number", re.compile(r"(?<![\d.,])(?:\d{1,3}(?:,\d{3})+|\d{4,})(?![\d.,])")),
)


def extract_constraints(text: str) -> list[dict[str, Any]]:
    """Extract must-preserve facts (numbers, names, dates, URLs, quotes, code)."""
    source = str(text or "")
    constraints: list[dict[str, Any]] = []
    seen: set[tuple[int, int]] = set()
    for kind, pattern in _CONSTRAINT_PATTERNS:
        for match in pattern.finditer(source):
            span = (match.start(), match.end())
            if span in seen:
                continue
            seen.add(span)
            constraints.append({"type": kind, "value": match.group(), "start": span[0], "end": span[1]})
    for match in re.finditer(r"\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b", source):
        span = (match.start(), match.end())
        if any(not (span[1] <= s[0] or span[0] >= s[1]) for s in seen):
            continue
        seen.add(span)
        constraints.append({"type": "proper_noun", "value": match.group(), "start": span[0], "end": span[1]})
    constraints.sort(key=lambda item: item["start"])
    return constraints


def _normalize_fact(value: str) -> str:
    return re.sub(r"\s+", " ", str(value or "").strip().lower())


def _digits(value: str) -> list[str]:
    return re.findall(r"\d+\.?\d*", str(value or "").replace(",", ""))


def _fact_present(kind: str, value: str, transformed_norm: str, transformed_digits: set[str]) -> bool:
    normalized = _normalize_fact(value)
    if normalized in transformed_norm:
        return True
    if kind == "and_or":
        return bool(re.search(r"\band/or\b|\bor\b", transformed_norm))
    if kind == "quote":
        core = _normalize_fact(value.strip('"“”'))
        return bool(core) and core in transformed_norm
    if kind in {"currency", "percentage", "number", "year", "date_iso", "date_quarter", "date_natural", "time", "range", "count", "measurement", "version"}:
        wanted = _digits(value)
        return bool(wanted) and all(num in transformed_digits for num in wanted)
    return False


def validate_preservation(original: str, transformed: str) -> dict[str, Any]:
    """Report constraints from original text that are absent from transformed."""
    constraints = extract_constraints(original)
    transformed_norm = _normalize_fact(transformed)
    transformed_digits = set(_digits(transformed))
    missing = [
        {"type": item["type"], "value": item["value"]}
        for item in constraints
        if not _fact_present(item["type"], item["value"], transformed_norm, transformed_digits)
    ]
    return {
        "checked": len(constraints),
        "kept": len(constraints) - len(missing),
        "missing": missing,
        "passed": not missing,
    }


# ---------------------------------------------------------------------------
# Writing audit: phrase scan + structure metrics
# ---------------------------------------------------------------------------

_ENGLISH_FUNCTION_WORDS = frozenset(
    {
        "the", "and", "is", "are", "was", "were", "of", "to", "in", "that", "it", "for",
        "with", "on", "this", "but", "not", "you", "have", "be", "as", "at", "or", "we",
        "they", "will", "would", "there", "their", "what", "which", "when", "from", "been",
        "has", "had", "its", "an", "by", "our", "your", "if", "than", "then", "them",
        "these", "those", "about", "into", "over", "after", "before", "how", "why", "where",
        "who", "can", "could", "should", "do", "does", "did", "so", "out", "just", "more",
        "most", "some", "such", "only", "also", "because", "while", "between", "through",
        "during", "being",
    }
)
_WORD_RE = re.compile(r"[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)?")
_CONNECTIVE_OPENERS = re.compile(
    r"^(however|moreover|furthermore|additionally|in addition|overall|consequently|nevertheless)\b",
    re.I,
)
_EVERY_OPENER_RE = re.compile(
    r"^every\s+[a-z][\w'-]*\s+(?:is|are|was|were|be|been|being|has|have|had|do|does|did|"
    r"can|will|shall|must|should|would|may|might|[a-z]+(?:s|ed))\b",
    re.I,
)
_SIGNPOST_RE = re.compile(
    r"\b(first,|next,|having (?:covered|established)|in (?:this|the following|the next) section|"
    r"as (?:mentioned|noted) (?:above|earlier)|let us turn|let's turn)\b",
    re.I,
)
_CLOSER_RE = re.compile(
    r",\s+(ensuring|highlighting|reflecting|allowing|enabling|underscoring|showcasing|"
    r"emphasizing|fostering|driving|paving|reinforcing|solidifying|demonstrating|"
    r"contributing to)\b[^.!?]*[.!?\"”]?$",
    re.I,
)
_CODA_START_RE = re.compile(
    r"^(ultimately,|in the end,|in conclusion|as we've seen|only time will tell|remember,|the future\b)",
    re.I,
)
_BOLD_COLON_RE = re.compile(r"^\s*[-*+]?\s*\*\*[^*]{1,40}\*\*\s*:", re.M)
_TRIAD_RE = re.compile(r"\b[A-Za-z][A-Za-z-]+,\s+[A-Za-z][A-Za-z-]+,\s+and\s+[A-Za-z][A-Za-z-]+\b")
_STOPWORDS = frozenset(
    {
        "the", "a", "an", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with",
        "by", "from", "is", "are", "was", "were", "be", "been", "being", "have", "has",
        "had", "do", "does", "did", "will", "would", "could", "should", "may", "might",
        "must", "can", "it", "its", "this", "that", "these", "those", "we", "you", "they",
        "i", "he", "she", "as", "than", "if", "then", "so", "not", "no", "yes", "into",
        "over", "under", "our", "your", "their",
    }
)


def _is_probably_english(text: str) -> bool:
    tokens = re.findall(r"[a-z']+", text.lower())
    if len(tokens) < 15:
        return True
    return sum(1 for token in tokens if token in _ENGLISH_FUNCTION_WORDS) / len(tokens) >= 0.10


def _mask_ignored_spans(text: str, include_quoted: bool = False) -> str:
    def blank(match: re.Match[str]) -> str:
        return re.sub(r"[^\n]", " ", match.group(0))

    masked = re.sub(r"```[\s\S]*?```", blank, text)
    masked = re.sub(r"`[^`\n]+`", blank, masked)
    if include_quoted:
        return masked
    masked = re.sub(r"(?m)^>.*$", blank, masked)
    masked = re.sub(r'"[^"]*"', blank, masked)
    masked = re.sub(r"“[^”]*”", blank, masked)
    return masked


def _position(text: str, offset: int) -> tuple[int, int]:
    line_start = text.rfind("\n", 0, offset) + 1
    return text.count("\n", 0, offset) + 1, offset - line_start + 1


def _line_at(text: str, offset: int) -> str:
    start = text.rfind("\n", 0, offset) + 1
    end = text.find("\n", offset)
    if end < 0:
        end = len(text)
    line = text[start:end].strip()
    return line if len(line) <= 160 else line[:157] + "..."


def _strip_markdown_for_prose(text: str) -> str:
    text = re.sub(r"```[\s\S]*?```", "\n\n", text)
    kept: list[str] = []
    for line in text.splitlines():
        if re.match(r"\s*>", line) or re.match(r"\s{0,3}#{1,6}\s+", line):
            kept.append("")
            continue
        line = re.sub(r"^\s*[-*+]\s+", "", line)
        line = re.sub(r"^\s*\d+[.)]\s+", "", line)
        line = re.sub(r"\*\*([^*]+)\*\*", r"\1", line)
        kept.append(line)
    return "\n".join(kept)


def _paragraphs(text: str) -> list[str]:
    stripped = _strip_markdown_for_prose(text)
    return [
        re.sub(r"\s+", " ", part).strip()
        for part in re.split(r"\n\s*\n", stripped)
        if part.strip()
    ]


def _words(text: str) -> list[str]:
    return [token.lower() for token in _WORD_RE.findall(text)]


def _split_sentences(text: str) -> list[str]:
    parts = re.split(r'([.!?]["”]?)\s+(?=["“]?[A-Z])', text)
    sentences: list[str] = []
    current = ""
    for part in parts:
        if re.match(r'^[.!?]["”]?$', part):
            current += part
            if current.strip():
                sentences.append(current.strip())
            current = ""
        else:
            current += part
    if current.strip():
        sentences.append(current.strip())
    return sentences


def _cv(values: Sequence[int]) -> float:
    if not values:
        return 0.0
    mean = sum(values) / len(values)
    if mean == 0:
        return 0.0
    return math.sqrt(sum((value - mean) ** 2 for value in values) / len(values)) / mean


def _content_bigrams(text: str) -> set[tuple[str, str]]:
    tokens = [word for word in _words(text) if len(word) > 3 and word not in _STOPWORDS]
    return set(zip(tokens, tokens[1:]))


def _structure_flag(metric: str, value: Any, threshold: str, detail: str, suggestion: str) -> dict[str, Any]:
    return {
        "metric": metric,
        "value": value,
        "threshold": threshold,
        "severity": "soft",
        "detail": detail,
        "suggestion": suggestion,
    }


def _scan_structure(text: str, genre: str = "prose") -> tuple[list[dict[str, Any]], dict[str, Any]]:
    paragraphs = _paragraphs(text)
    prose_text = "\n\n".join(paragraphs)
    sentences = _split_sentences(prose_text)
    sentence_lengths = [len(_words(sentence)) for sentence in sentences]
    prose_words = _words(prose_text)
    para_lengths = [len(_words(paragraph)) for paragraph in paragraphs]
    metrics: dict[str, Any] = {
        "sentence_burstiness": round(_cv(sentence_lengths), 3),
        "summary_sandwich": 0.0,
        "paragraph_cv": round(_cv(para_lengths), 3),
        "sentence_mean_len": round(sum(sentence_lengths) / len(sentence_lengths), 1) if sentence_lengths else 0,
        "triad_density": round((len(_TRIAD_RE.findall(prose_text)) / len(prose_words) * 1000), 3) if prose_words else 0,
        "em_dash_per_1k": round((text.count("—") / len(prose_words) * 1000), 3) if prose_words else 0,
        "bold_colon_listicle_count": len(_BOLD_COLON_RE.findall(text)),
        "one_line_staccato_share": 0.0,
        "connective_paragraph_openers": 0,
        "every_template_openers": 0,
        "signpost_density": 0.0,
        "opener_unique_ratio": 0.0,
        "top_opener_share": 0.0,
        "max_consecutive_opener": 0,
        "participial_closer_share": 0.0,
        "conclusion_coda": False,
        "max_staccato_run": 0,
        "paragraph_count": len(paragraphs),
        "sentence_count": len(sentences),
        "word_count": len(prose_words),
    }
    flags: list[dict[str, Any]] = []
    suppressions = {"docs": {"bold_colon_listicle"}, "social": {"one_line_staccato"}}.get(genre, set())

    if len(paragraphs) >= 2:
        first = _content_bigrams(paragraphs[0])
        last = _content_bigrams(paragraphs[-1])
        union = first | last
        metrics["summary_sandwich"] = round(len(first & last) / len(union), 3) if union else 0.0

    if len(sentences) >= 8 and metrics["sentence_burstiness"] < 0.55:
        flags.append(
            _structure_flag(
                "sentence_burstiness",
                metrics["sentence_burstiness"],
                "< 0.55 over at least 8 prose sentences",
                "Sentence lengths are unusually uniform for running prose.",
                "Vary sentence length and cadence; confirm whether formal reference prose needs the uniformity.",
            )
        )

    if len(paragraphs) >= 3:
        coda = bool(_CODA_START_RE.search(paragraphs[-1]))
        if not coda:
            coda = len(_content_bigrams(paragraphs[0]) & _content_bigrams(paragraphs[-1])) >= 2
        metrics["conclusion_coda"] = coda
        if coda:
            flags.append(
                _structure_flag(
                    "conclusion_coda",
                    1,
                    "stock coda opener or 2+ repeated first-paragraph bigrams in the last paragraph",
                    "The ending reads like a recap or moral coda instead of a concrete final point.",
                    "Cut the wrap-up or end on a specific fact.",
                )
            )

    if metrics["bold_colon_listicle_count"] >= 3 and "bold_colon_listicle" not in suppressions:
        flags.append(
            _structure_flag(
                "bold_colon_listicle",
                metrics["bold_colon_listicle_count"],
                ">= 3 bold-label colon lines",
                "The raw Markdown has repeated bold-label listicle formatting.",
                "Convert to prose or plain bullets, or keep only real reference labels.",
            )
        )

    if paragraphs:
        one_line = 0
        for paragraph in paragraphs:
            para_sentences = _split_sentences(paragraph)
            if len(para_sentences) == 1 and len(_words(para_sentences[0])) < 12:
                one_line += 1
        metrics["one_line_staccato_share"] = round(one_line / len(paragraphs), 3)
        if (
            len(paragraphs) >= 6
            and metrics["one_line_staccato_share"] > 0.6
            and "one_line_staccato" not in suppressions
        ):
            flags.append(
                _structure_flag(
                    "one_line_staccato",
                    metrics["one_line_staccato_share"],
                    "> 0.60 over at least 6 paragraphs",
                    "Most paragraphs are short single-sentence beats.",
                    "Merge related beats and vary paragraph length.",
                )
            )

    connective = sum(1 for paragraph in paragraphs if _CONNECTIVE_OPENERS.search(paragraph))
    metrics["connective_paragraph_openers"] = connective
    if connective >= 3 or (len(paragraphs) >= 8 and connective / len(paragraphs) > 0.4):
        flags.append(
            _structure_flag(
                "connective_paragraph_openers",
                connective,
                ">= 3 paragraphs or > 40% of 8+ paragraphs",
                "Paragraphs repeatedly open with formal transition words.",
                "Replace scaffold openers with specific topic sentences.",
            )
        )

    every_openers = sum(1 for paragraph in paragraphs if _EVERY_OPENER_RE.search(paragraph))
    metrics["every_template_openers"] = every_openers
    if every_openers >= 2:
        flags.append(
            _structure_flag(
                "every_template_openers",
                every_openers,
                ">= 2 paragraphs opening 'Every <noun> <verb>'",
                "Paragraphs repeatedly open on the same template.",
                "Vary the paragraph openings.",
            )
        )

    if prose_words:
        signposts = len(_SIGNPOST_RE.findall(prose_text))
        metrics["signpost_density"] = round(signposts / len(prose_words) * 100, 3)
        if len(prose_words) >= 150 and metrics["signpost_density"] > 0.6:
            flags.append(
                _structure_flag(
                    "signpost_density",
                    metrics["signpost_density"],
                    "> 0.6 per 100 prose words, minimum 150 words",
                    "The text over-explains its own structure.",
                    "Remove roadmap language unless the genre needs it.",
                )
            )

    if len(sentences) >= 5:
        openers: list[str] = []
        for sentence in sentences:
            sentence_words = _words(sentence)
            if sentence_words:
                openers.append(sentence_words[0])
        enumeration = {"the", "a", "an", "section", "chapter", "figure", "table", "step", "part", "appendix"}
        counted = [opener for opener in openers if opener not in enumeration]
        top_count = 0
        if counted:
            counts = Counter(counted)
            top_count = max(counts.values())
            metrics["opener_unique_ratio"] = round(len(counts) / len(counted), 3)
            metrics["top_opener_share"] = round(top_count / len(counted), 3)
        run = max_run = 0
        previous = None
        for opener in counted:
            run = run + 1 if opener == previous else 1
            previous = opener
            max_run = max(max_run, run)
        metrics["max_consecutive_opener"] = max_run
        top_repeat = metrics["top_opener_share"] > 0.25 and top_count >= 4
        if metrics["opener_unique_ratio"] < 0.55 or top_repeat or max_run >= 4:
            flags.append(
                _structure_flag(
                    "opener_repetition",
                    metrics["opener_unique_ratio"],
                    "unique ratio < 0.55, one opener > 25% with 4+ uses, or 4 identical consecutive openers",
                    "Sentence openings repeat in a template-like rhythm.",
                    "Rewrite repeated starts; step-by-step docs may need repeated imperative openers.",
                )
            )

    if sentences:
        closer_count = sum(1 for sentence in sentences if _CLOSER_RE.search(sentence))
        metrics["participial_closer_share"] = round(closer_count / len(sentences), 3)
        if len(sentences) >= 8 and metrics["participial_closer_share"] >= 0.15:
            flags.append(
                _structure_flag(
                    "participial_closer_share",
                    metrics["participial_closer_share"],
                    ">= 0.15 over at least 8 prose sentences",
                    "Many sentences end with editorial -ing consequence tails.",
                    "Make the consequence concrete or cut the tail.",
                )
            )

    staccato_units = [u.strip() for u in re.split(r"\s*[—;]\s*|(?<=[.!?])\s+", text) if u.strip()]
    staccato_run = max_staccato_run = 0
    for unit in staccato_units:
        if len(_words(unit)) <= 5:
            staccato_run += 1
            max_staccato_run = max(max_staccato_run, staccato_run)
        else:
            staccato_run = 0
    metrics["max_staccato_run"] = max_staccato_run
    if max_staccato_run >= 4:
        flags.append(
            _structure_flag(
                "staccato_run",
                max_staccato_run,
                ">= 4 consecutive sentence-like units of <= 5 words",
                "A run of tiny clipped sentences reads as staccato AI cadence.",
                "Join related beats or vary sentence length.",
            )
        )

    return flags, metrics


def audit_writing(
    text: str,
    *,
    original: str | None = None,
    genre: str = "prose",
    include_quoted: bool = False,
) -> dict[str, Any]:
    """Scan prose for AI-writing tells, structure flags and preservation gaps."""
    source = str(text or "")
    normalized_genre = genre if genre in {"prose", "docs", "social"} else "prose"
    result: dict[str, Any] = {
        "medium": "writing",
        "genre": normalized_genre,
        "non_english": False,
        "findings": [],
        "flags": [],
        "metrics": {},
        "counts": {"hard": 0, "soft": 0, "total": 0},
        "preservation": None,
    }
    if original is not None:
        result["preservation"] = validate_preservation(str(original), source)
    if not source.strip():
        return result
    if not _is_probably_english(source):
        result["non_english"] = True
        return result

    scan_text = _mask_ignored_spans(source, include_quoted)
    findings: list[dict[str, Any]] = []
    seen: set[tuple[int, int, str]] = set()

    def add_finding(start: int, end: int, category: str, severity: str, suggestion: str) -> None:
        key = (start, end, category)
        if key in seen or start < 0 or end <= start:
            return
        seen.add(key)
        line, column = _position(source, start)
        match_text = source[start:end].strip()
        if len(match_text) > 120:
            match_text = match_text[:117] + "..."
        findings.append(
            {
                "category": category,
                "severity": severity,
                "line": line,
                "column": column,
                "evidence": match_text,
                "context": _line_at(source, start),
                "suggestion": suggestion,
            }
        )

    for pattern, category, severity, suggestion in _PHRASE_PATTERNS:
        for match in pattern.finditer(scan_text):
            add_finding(match.start(), match.end(), category, severity, suggestion)
    for pattern, category, severity, suggestion in _STRUCTURAL_PATTERNS:
        for match in pattern.finditer(scan_text):
            if "finding" in match.re.groupindex:
                add_finding(match.start("finding"), match.end("finding"), category, severity, suggestion)
            else:
                add_finding(match.start(), match.end(), category, severity, suggestion)

    findings.sort(key=lambda item: (item["line"], item["column"], item["category"]))
    flags, metrics = _scan_structure(source, normalized_genre)
    hard = sum(1 for item in findings if item["severity"] == "hard")
    soft = len(findings) - hard
    result.update(
        {
            "findings": findings,
            "flags": flags,
            "metrics": metrics,
            "counts": {"hard": hard, "soft": soft, "total": len(findings)},
        }
    )
    return result


# ---------------------------------------------------------------------------
# UI scanner
# ---------------------------------------------------------------------------

_UI_RULES: tuple[tuple[str, re.Pattern[str], str, str, str], ...] = (
    ("gradient_text", re.compile(r"bg-clip-text[^\n]{0,120}text-transparent|text-transparent[^\n]{0,120}bg-clip-text|background-clip\s*:\s*text", re.I), "surfaces", "hard", "Use solid primary text color."),
    ("colored_glow", re.compile(r"shadow-\[[^\]]*(?:rgba?\([^)]*\)|#[0-9a-fA-F]{3,8})[^\]]*\]|drop-shadow-\[|shadow-(?:purple|violet|indigo|fuchsia|pink|rose|blue|cyan)-\d{2,3}|(?:box|drop)-shadow\s*:[^;\n]*(?:rgba?\([^)]*\)|#[0-9a-fA-F]{3,8})", re.I), "surfaces", "hard", "Remove colored glows; use surface steps and hairlines for depth."),
    ("blur_blob", re.compile(r"blur-(?:2xl|3xl)|blur-\[[1-9]\d*px\]|filter\s*:\s*blur\(|radial-gradient\(", re.I), "surfaces", "soft", "Remove decorative blobs and color washes behind content."),
    ("neon_border", re.compile(r"border-(?:purple|violet|indigo|fuchsia|pink|blue|cyan|emerald|green)-\d{3}|ring-(?:purple|violet|indigo|fuchsia|pink|blue|cyan|emerald|green)-\d{3}", re.I), "surfaces", "soft", "Use a quiet hairline at 6-10% opacity."),
    ("glass_card", re.compile(r"backdrop-blur[^\n]{0,80}(?:bg-white/\d+|border-white/\d+)", re.I), "surfaces", "soft", "Use a plain raised surface with a hairline."),
    ("emoji", re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF]", re.UNICODE), "icons", "hard", "Replace emoji icons/labels with one line icon set or plain text."),
    ("tracked_uppercase", re.compile(r"uppercase[^\n]{0,80}tracking-(?:widest|wider|wide)|tracking-(?:widest|wider|wide)[^\n]{0,80}uppercase|text-transform\s*:\s*uppercase", re.I), "type", "hard", "Use sentence case with normal or slightly open tracking."),
    ("heavy_heading", re.compile(r"<(?:h[1-3])[^>]{0,160}font-(?:bold|extrabold|black)|<(?:h[1-3])[^>]{0,160}fontWeight\s*:\s*(?:700|800|900)|text-(?:[3-6]xl)[^>\n]{0,80}font-(?:bold|extrabold|black)|font-(?:extrabold|black)\b", re.I), "type", "soft", "Use weights 400-500 (600 rarely) and let size carry hierarchy."),
    ("negative_tracking_small", re.compile(r"text-(?:xs|sm)\b[^\n]{0,80}tracking-tight|tracking-tight[^\n]{0,80}text-(?:xs|sm)", re.I), "type", "soft", "Never use negative tracking on small text."),
    ("italic_emphasis", re.compile(r"<em\b|\bitalic\b|font-style\s*:\s*italic", re.I), "type", "soft", "Use color or weight instead of italic emphasis."),
    ("greeting_headline", re.compile(r"\b(?:welcome back|hi there|hello,|hey there)\b[^\n]{0,60}[!,👋]|أهلاً بعودتك|ברוך שובך", re.I), "copy", "hard", "Title the page or period instead of greeting the user."),
    ("exclamation", re.compile(r">[^<>{}]{0,80}[A-Za-z][^<>{}]{0,80}!{1,2}[^<>{}]{0,40}<|[\"'`][^\"'`\n]{0,80}[A-Za-z][^\"'`\n]{0,80}!{1,2}[^\"'`\n]{0,40}[\"'`]", re.I), "copy", "soft", "Remove exclamation marks from interface text."),
    ("placeholder_copy", re.compile(r"placeholder\s*=\s*[\"'`](?:Search|Type|Enter|Ask|What)[^\"'`]{0,60}(?:\.\.\.|…)|>\s*(?:Search anything|Type here|What's on your mind)[^<]{0,40}<", re.I), "copy", "soft", "Use a short label such as 'Search'."),
    ("hype_copy", re.compile(r"\b(?:supercharge|seamless(?:ly)?|unlock|magic(?:al)?|revolutioni[sz]e|game[- ]chang(?:er|ing)|ai-powered|world-class|best-in-class|next-level|cutting-edge|transformative|effortless)\b", re.I), "copy", "soft", "Say what the thing actually does."),
    ("fake_data", re.compile(r"\b123,456\b|\b\d{3},\d{6}\b|\[X\]|Lorem ipsum|John Doe|Jane Doe", re.I), "copy", "soft", "Use plausible mock data or a visibly marked slot for real facts."),
    ("badge_slop", re.compile(r"\b(?:PRO|New|Beta)\b[^\n]{0,8}[✨🚀]|badge[^\n]{0,40}\b(?:PRO|New|Beta)\b", re.I), "components", "soft", "Remove decorative badges or make them quiet text."),
    ("looping_animation", re.compile(r"animate-(?:pulse|ping|bounce|shimmer)|animation\s*:[^;\n]*(?:pulse|ping|shimmer|infinite|bounce)", re.I), "motion", "hard", "Keep motion only when it explains something; remove decorative loops."),
    ("transition_all", re.compile(r"\btransition-all\b|transition\s*:\s*all\b", re.I), "motion", "soft", "Name the animated properties (colors, opacity, transform)."),
    ("hover_scale", re.compile(r"hover:scale-\d+|hover\s*:\s*scale\([^)]*\)", re.I), "motion", "soft", "Use a color or surface step on hover, a tiny press scale only."),
    ("parallax_scroll", re.compile(r"\bparallax\b|data-aos\b|animate-on-scroll|scroll-trigger|gsap\.?registerPlugin\([^)]*ScrollTrigger", re.I), "motion", "soft", "Keep the layout static or use one purposeful entrance."),
    ("bouncy_motion", re.compile(r"\bspring\b[^\n]{0,60}\b(?:bounce|overshoot|stiffness|damping)\b|cubic-bezier\([^)]*1\.[2-9]", re.I), "motion", "soft", "Use one ease-out curve without bounce or overshoot."),
    ("layout_animation", re.compile(r"\btransition-(?:all|height|width|top|left|right|bottom|margin|padding)\b|transition\s*:\s*(?:all|height|width|top|left|right|bottom|margin|padding)\b", re.I), "motion", "hard", "Animate only color, background, border, opacity and transform."),
    ("glossy_visual", re.compile(r"\b(?:glossy|blob|orbs?|nebula|hologram|liquid chrome|floating cube|glowing brain)\b", re.I), "visuals", "soft", "Replace decorative filler with a real product visual or preview."),
    ("stat_mini_chart", re.compile(r"\bsparkline\b|\bmini[-_ ]?(?:bar|chart|spark)\b", re.I), "components", "soft", "Stat cards need a label, figure and change, not decorative mini charts."),
    ("trailing_label_period", re.compile(r"<(?:button|label)[^>]*>[^<]{1,60}(?<!\.)\.(?!\.)\s*</(?:button|label)>", re.I), "copy", "soft", "Labels and buttons end without a period."),
)

_COUNTED_UI_RULES: tuple[tuple[str, re.Pattern[str], int, str, str, str], ...] = (
    ("pill_overuse", re.compile(r"\brounded-full\b", re.I), 6, "components", "soft", "Use radius by size and nested-radius math instead of pills everywhere."),
    ("arbitrary_spacing", re.compile(r"(?:m[trblxy]?|p[trblxy]?|gap|space-[xy]|h|w|size|top|left|right|bottom|inset|rounded)-\[(\d+(?:\.\d+)?)px\]", re.I), 1, "spacing", "soft", "Use steps on the 4px scale instead of arbitrary values."),
)


def is_ui_source(text: str) -> bool:
    value = str(text or "")
    return bool(
        re.search(r"<\s*(?:html|body|div|span|button|section|header|nav|main|svg|style|template)\b|className\s*=|class\s*=|style\s*=\s*\{|^\s*[.#@][\w-]+\s*[{\[],", value, re.I | re.M)
        or re.search(r"\b(?:flex|grid|rounded-|px-\d|py-\d|text-(?:xs|sm|xl)|bg-gradient|tailwind)\b", value, re.I)
    )


def audit_ui(text: str, *, path: str = "") -> dict[str, Any]:
    """Scan UI source for common AI-generated interface tells."""
    source = str(text or "")
    lines = source.splitlines()
    findings: list[dict[str, Any]] = []
    seen: set[tuple[int, int, str]] = set()

    def add(match: re.Match[str], category: str, severity: str, fix: str, evidence: str | None = None) -> None:
        start = match.start()
        line, column = _position(source, start)
        key = (line, column, category)
        if key in seen:
            return
        seen.add(key)
        snippet = (evidence if evidence is not None else match.group(0)).strip()
        if len(snippet) > 120:
            snippet = snippet[:117] + "..."
        findings.append(
            {
                "category": category,
                "severity": severity,
                "line": line,
                "column": column,
                "evidence": snippet,
                "context": _line_at(source, start),
                "fix": fix,
            }
        )

    # Hue gradients: purple/violet/blue family gradients on surfaces or text.
    for index, line in enumerate(lines, 1):
        lower = line.lower()
        if ("gradient" in lower or re.search(r"\b(?:from|via|to)-(?:purple|violet|indigo|fuchsia|magenta|pink|blue|sky|cyan|rose)-\d", lower)):
            hue_hits = re.findall(r"(?:purple|violet|indigo|fuchsia|magenta|pink|blue|sky|cyan|rose)", lower)
            if len(set(hue_hits)) >= 2 and ("gradient" in lower or re.search(r"\b(?:from|via|to)-", lower)):
                findings.append(
                    {
                        "category": "hue_gradient",
                        "severity": "hard",
                        "line": index,
                        "column": 1,
                        "evidence": line.strip()[:120],
                        "context": line.strip()[:160],
                        "fix": "Use one neutral surface; keep color in the accent or a meaningful moment.",
                    }
                )
    for name, pattern, category, severity, fix in _UI_RULES:
        for match in pattern.finditer(source):
            add(match, category, severity, fix)

    for name, pattern, threshold, category, severity, fix in _COUNTED_UI_RULES:
        matches = list(pattern.finditer(source))
        if name == "arbitrary_spacing":
            matches = []
            for match in pattern.finditer(source):
                number = float(match.group(1))
                if number % 4 != 0:
                    matches.append(match)
            if matches:
                sample = matches[0]
                add(sample, category, severity, fix)
                # Report a few distinct offending values, not every occurrence.
                reported = {sample.group(0)}
                for match in matches[1:]:
                    if len(reported) >= 4:
                        break
                    text_value = match.group(0)
                    if text_value in reported:
                        continue
                    reported.add(text_value)
                    add(match, category, severity, fix)
            continue
        if len(matches) >= threshold:
            sample = matches[0]
            line, column = _position(source, sample.start())
            findings.append(
                {
                    "category": category,
                    "severity": severity,
                    "line": line,
                    "column": column,
                    "evidence": f"{name}: {len(matches)} occurrences",
                    "context": f"{len(matches)} x {sample.group(0)}",
                    "fix": fix,
                }
            )

    # RTL and CJK checks only when the source actually contains those scripts.
    has_rtl = bool(re.search(r"[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]", source))
    if has_rtl:
        if re.search(r"<(?:html|body)\b(?![^>]*\bdir\s*=\s*[\"']rtl[\"'])", source, re.I):
            line = source[: re.search(r"<(?:html|body)\b", source, re.I).start()].count("\n") + 1
            findings.append(
                {
                    "category": "rtl_direction",
                    "severity": "hard",
                    "line": line,
                    "column": 1,
                    "evidence": "missing dir=\"rtl\" on root",
                    "context": _line_at(source, re.search(r"<(?:html|body)\b", source, re.I).start()),
                    "fix": "Set dir=\"rtl\" and the right lang on the root; use logical properties.",
                }
            )
        physical = re.compile(r"\b(?:ml|mr|pl|pr|left|right|text-left|text-right)-")
        for match in physical.finditer(source):
            add(match, "rtl_logical_properties", "soft", "Use logical properties: ms-*/me-*/ps-*/pe-*/start-*/end-*/text-start.")
        if re.search(r"[\u0660-\u0669\u06F0-\u06F9]", source) and re.search(r"[0-9]", source):
            add(
                re.search(r"[\u0660-\u0669\u06F0-\u06F9]", source),
                "rtl_digits",
                "soft",
                "Use one digit system across the screen.",
            )

    has_cjk = bool(re.search(r"[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]", source))
    if has_cjk:
        if re.search(r"<(?:html|body)\b(?![^>]*\blang\s*=)", source, re.I):
            start = re.search(r"<(?:html|body)\b", source, re.I).start()
            findings.append(
                {
                    "category": "cjk_lang",
                    "severity": "soft",
                    "line": source[:start].count("\n") + 1,
                    "column": 1,
                    "evidence": "missing lang attribute on root",
                    "context": _line_at(source, start),
                    "fix": "Set lang (ko, ja, zh-Hans or zh-Hant) and load a family drawn for the script.",
                }
            )
        for match in re.finditer(r"\bitalic\b|font-style\s*:\s*italic", source, re.I):
            add(match, "cjk_italic", "soft", "CJK fonts have no real italic; use weight or color.")

    findings.sort(key=lambda item: (item["line"], item["column"], item["category"]))
    hard = sum(1 for item in findings if item["severity"] == "hard")
    return {
        "medium": "ui",
        "path": str(path or ""),
        "findings": findings,
        "counts": {"hard": hard, "soft": len(findings) - hard, "total": len(findings)},
    }


# ---------------------------------------------------------------------------
# Guides
# ---------------------------------------------------------------------------


def build_writing_guide(preset: Any = DEFAULT_VOICE) -> str:
    voice = normalize_voice(preset)
    return (
        "[Humanization - Writing guide] (adapted from theclaymethod/unslop, MIT)\n"
        "Contract: read the whole source first, including headings and endings. Find the smallest span with a "
        "concrete defect and explain what it obscures, repeats, exaggerates or contradicts. Empty framing can go "
        "only when deletion costs no meaning. Edit only confirmed defects; copy other sentences byte-for-byte in "
        "order. With no findings return the source exactly. Preserve facts, scope, attribution, code, quotations, "
        "register and uncertainty; keep 'never', 'must' and 'all' exactly where they define requirements. A preset "
        "changes delivery only. Replace vague headings or praise with the actor, action or result in the source; "
        "do not fix a scanner hit by inventing a claim. For a list, return one validated replacement per item.\n\n"
        f"{voice_preset_summary(voice)}\n\n"
        "Audit findings to cut or question: throat-clearing openers; filler and stacked hedges; business jargon "
        "(delve, leverage, robust, comprehensive, landscape, seamless, showcase, testament, underscore, pivotal); "
        "significance inflation and promotional language; binary contrasts ('not X. Y.'), negative parallelism "
        "('not only... but also'), forced triads, dramatic staccato fragments, rhetorical self-Q&A, summary "
        "sandwiches, generic positive conclusions, chatbot residue, vague attributions and knowledge-cutoff "
        "disclaimers. Hard hits are direct replacements; soft hits are register-dependent questions. Protect "
        "quotations, code blocks, inline code, technical/legal uses, measured claims, genuine offers and language "
        "natural to the genre.\n\n"
        "Structure checks (advisory): sentence-length burstiness (CV below 0.55 over 8+ sentences), repeated "
        "sentence openers (unique ratio < 0.55, one opener > 25% with 4+ uses or 4 consecutive), connective "
        "paragraph openers, 'Every <noun> <verb>' openers, participial -ing tails (>= 15% of 8+ sentences), "
        "bold-colon listicles (>= 3; ignored for docs), one-line staccato paragraphs (> 60% of 6+; ignored for "
        "social), signpost density, conclusion codas and long staccato runs. Do not impose a sentence-length "
        "target, active voice or short paragraphs on prose that is already natural.\n\n"
        "Preservation: keep numbers, percentages, dates, times, ranges, proper nouns, URLs, emails, code refs, "
        "versions, references and direct quotations exact; keep causal claims, comparisons, conditions, negations "
        "and scope qualifiers equivalent. Never invent a person, anecdote, number or quote. Score transformed "
        "prose on directness, rhythm, concrete verbs, reader trust, human authenticity, density, fact preservation "
        "and template avoidance (32/40 minimum). Use `cardinal_humanize` with original=<source> to check missing "
        "constraints and re-scan the draft."
    )


def build_ui_guide() -> str:
    return (
        "[Humanization - UI guide] (adapted from heydamir/unslop by Damir Sokolovsky, CC BY 4.0)\n"
        "What good looks like: one bright element per screen carries color and craft; chrome (nav, buttons, "
        "text) stays quiet with one tinted neutral ramp and one rare accent; the visual has a clear one-sentence "
        "idea and belongs to this product; text sits on calm empty space; previews use real product material and "
        "plausible data.\n\n"
        "Direction (write these five lines before editing, derived from the product, never from trends):\n"
        "- Product: what it does and for whom, one plain sentence.\n"
        "- Character: two or three concrete words (calm, exact, warm; fast, technical, playful). Never clean, "
        "modern, sleek, minimal or premium.\n"
        "- World: the place or material the product belongs to (paper and ink, instruments and night shifts, "
        "maps and window light) which sets neutral tint, accent and visual.\n"
        "- Moments: one or two places that get rich color/material/detail.\n"
        "- Signature: one small consistent detail only this product would have.\n\n"
        "Fix in nine passes, finishing each across the whole screen before the next: 1) Spacing: 4px grid, same "
        "thing same size, smaller gaps inside groups than between them, aligned columns, padding by density "
        "(compact 16, cards 20-24, page 24-32), nav rows 32-36 with 2-4 gap. 2) Color: one tinted neutral ramp, "
        "three text roles, one accent used rarely at 4.5:1 contrast, semantic colors toned down; remove hue "
        "gradients, gradient text, glows, colored shadows, radial washes and blobs; borders are 6-10% hairlines; "
        "dark depth from surface steps, light shadows neutral and small. 3) Icons: one line set (lucide if none), "
        "16 or 18px at 1.5 stroke, text-role color, fixed box and 8-10px gap, no emoji, drop decorative icons. "
        "4) Copy: plain specific headlines that could only fit this product, no exclamation marks, no greeting "
        "headlines, short labels, changes say what they compare to, no trailing periods on labels/buttons, no hype "
        "words or 'AI-powered', no unverified claims or invented data/testimonials, quiet badges. 5) Type: one "
        "interface family plus at most one partner, a few sizes, weights 400/500 (600 rare), no 700-900 headings, "
        "sentence case, no wide tracking on uppercase labels, no negative tracking on small text, tabular numerals "
        "in one format, no italic. 6) Layout: keep sections/order; real app proportions (sidebar 240-280, content "
        "fluid capped 1440-1600, not a narrow centered column); hero is a real scene with calm space or an "
        "asymmetric split, not stacked/centered template; one primary and at most one secondary action; quiet nav; "
        "compose the first screen as a whole; mobile stacks in reading order, no text below 11px. 7) Details: "
        "nested radius (inner = outer - padding, min 4; controls 8-10, cards 12-16, panels 14-20, not everything a "
        "pill), quiet mono counts/meta, keycaps for shortcuts, charts on muted grid with one accent and a clear "
        "hierarchy, stat cards are label + figure + change (no mini charts), varied card sizes/rhythm, hover/focus "
        "states inside the palette, flat simple logo, signature detail used where it belongs. 8) Visuals: remove "
        "glossy orbs/blobs/nebulas/cubes/holograms/robots/brains; dashboards rarely need images — use the product "
        "itself or code-built previews; landing heroes get a scene from the world or a product preview; write the "
        "image prompt as one plain sentence, show prompt/model/size and ask before any paid generation; match image "
        "edges to the page background. 9) Motion: remove unexplained loops (pulse, ping, shimmer, breathing, "
        "bounce), transition-all, hover:scale, parallax and scroll animation; keep feedback that explains (hover "
        "color/surface, tiny press scale, menu fade/rise, number tween); animate only color, background, border, "
        "opacity and transform; one ease-out curve (cubic-bezier(0.22, 1, 0.36, 1)), 120-180ms feedback, 160-220ms "
        "popovers, 300-500ms entrances, 40-60ms stagger, 6-12px rise, 0.97-0.98 press.\n\n"
        "RTL: set dir=\"rtl\" and lang, use logical properties (ms/me/ps/pe/start/end/text-start), mirror layout and "
        "directional icons only, isolate mixed Latin/numbers with <bdi>, one digit system, zero tracking on Arabic, "
        "line-height 1.6-1.8 body / 1.3-1.4 headings, Arabic punctuation and locale formatting. CJK: set lang, load "
        "a family drawn for the script, no italic, weights 400/500/700, line-height 1.5-1.7, respect script line "
        "breaking.\n\n"
        "Do not: rename the product, change features/content/section order, replace removed decoration with another "
        "trend (glass, grain, noise, neon, bento), invent features/claims/data, use a fake before, or give every "
        "product the same look. Template check: if swapping the product name still fits, push the direction harder "
        "in copy, visual and signature detail. Use `cardinal_humanize` with mode=\"audit\", medium=\"ui\" on the "
        "edited source to check the signs again."
    )


def build_media_guide(preset: Any = DEFAULT_VOICE) -> str:
    voice = normalize_voice(preset)
    return (
        "[Humanization - Media guide] (voicing, audio, video and compositing; writing/UI passes adapt "
        "theclaymethod/unslop, MIT and heydamir/unslop by Damir Sokolovsky, CC BY 4.0)\n"
        "What good looks like: one clear idea carried by picture and sound; footage, voices, sounds and "
        "graphics belong to this project rather than a template; every cut, transition, graphic and "
        "sound cue has a reason; dialogue and voice stay intelligible over music; picture, audio, "
        "captions and graphics agree on timing and story; use real material and claims, never "
        "placeholder or invented assets.\n\n"
        "Direction (write these before touching assets, derived from the brief): Audience & platform "
        "(where it plays, aspect ratio, duration, loudness and format targets); Story (one-sentence "
        "goal and feeling); Character (two or three concrete words, never generic 'modern', "
        "'cinematic' or 'premium'); World (real setting, material, palette and sound texture); Moments "
        "(one or two beats that earn emphasis, color, music or motion); Signature (one recurring detail "
        "— type, transition, sound motif or grade — tied to the subject).\n\n"
        "Order of work: 1) Probe and inventory every input (streams, codecs, duration, frame rate, "
        "resolution, sample rate, channels, loudness, timecode, fonts and missing assets); 2) script, "
        "storyboard, shot list or beat sheet and asset list; 3) assemble the picture/edit in order "
        "with the strongest opening and a motivated ending; 4) record or generate voice and sound, "
        "then edit dialogue, music, sfx and room tone into a balanced mix; 5) build motion graphics, "
        "titles, compositing and VFX; 6) grade picture and audio consistently; 7) add captions, titles "
        "and export; 8) verify the actual output and deliver renders plus project/stems.\n\n"
        f"Voicing (preset used for scripts: {voice_preset_summary(voice)}): write for the ear — short "
        "spoken sentences, natural contractions, one idea per sentence, no AI filler, buzzwords, "
        "forced triads, greeting headlines or corporate warmth. Mark pronunciation for names, "
        "acronyms, numbers and foreign terms; mark pauses, emphasis, pace and tone where they matter. "
        "Pick a voice that fits the story and test a short sample before a full read; vary pacing and "
        "emphasis so takes do not sound monotone, keep breaths natural and cuts seamless, and label "
        "takes. Never clone a voice, imitate a real person or use a paid voice/asset service without "
        "permission; check rights and consent. Keep names, numbers, claims and quotations exact.\n\n"
        "Audio: capture or source the cleanest track you can and fix noise at the source before "
        "processing; use gentle high-pass, de-noise and de-essing and avoid watery artifacts. Work at "
        "48 kHz (24-bit masters for video; keep higher source rates when given). Build a hierarchy: "
        "dialogue/voice first, then key sfx, then music and ambience; duck music under speech, use "
        "short fades to avoid clicks and abrupt cuts, and keep room tone continuous. Target platform "
        "loudness (about -14 LUFS integrated stereo for web/video, -16 LUFS for mono/podcast, -23 LUFS "
        "for broadcast) with true peak at or below -1 dBTP and no clipping; check consistent level "
        "across scenes, stereo balance, phase and audio/video sync. Keep stems and original audio.\n\n"
        "Video and edit: check source frame rate, resolution, color space and timecode, then keep one "
        "consistent timeline format; cut on action and motivation, use J/L cuts to smooth dialogue, "
        "and vary shot length with the story instead of frantic cutting or dead air. Respect "
        "continuity, eye-line, screen direction, 180-degree rule and platform safe areas for 16:9, "
        "9:16 and 1:1; keep captions readable, in sync and inside safe margins. Use transitions only "
        "when they express a cut in time, place or tone; avoid whoosh/glitch libraries and decorative "
        "loops. Export the right codec, bitrate, pixel format and audio track (typically H.264/H.265 "
        "yuv420p with AAC 48 kHz) and probe the file before delivery.\n\n"
        "Compositing and motion graphics: keep layers named, precomps small and projects "
        "non-destructive; match plate resolution, frame rate, color space, grain and lens character; "
        "key and track with clean edges and check motion blur, hold frames and roto over moving "
        "backgrounds. Match light direction, shadow softness, color temperature and grain so elements "
        "sit in the plate; animate with one consistent easing language (ease-out for arrivals, holds "
        "on readable frames, 120-180 ms UI-like feedback, motivated 300-500 ms entrances, 40-60 ms "
        "stagger) and only when motion explains a change. Use one type family, clear hierarchy, "
        "tabular numerals for changing data and safe margins for titles/lower thirds; avoid gradient "
        "glows, neon grids, floating particles, chrome blobs, generic tech HUDs and template motion. "
        "Render passes/previews where useful and check alpha edges and color.\n\n"
        "Do not: invent footage, voices, testimonials, data or claims; hide bad audio under loud "
        "music; use unmotivated whip-pan/zoom/glitch/loop transitions; slap generic cinematic teal-"
        "orange grades or huge all-caps titles on everything; overwrite originals; or claim a render "
        "succeeded without probing and reviewing the actual file. Use `cardinal_humanize` with "
        "mode=\"guide\", medium=\"media\" for this checklist, and audit scripts/overlay UI with "
        "medium=\"writing\" or \"ui\"."
    )


# ---------------------------------------------------------------------------
# Formatting and tool entrypoint
# ---------------------------------------------------------------------------


def format_writing_audit(audit: Mapping[str, Any], *, path: str = "") -> str:
    counts = audit.get("counts", {})
    lines: list[str] = []
    header = f"[Humanization] Writing audit"
    if path:
        header += f" for {path}"
    header += (
        f" — {counts.get('total', 0)} finding(s) "
        f"({counts.get('hard', 0)} hard, {counts.get('soft', 0)} soft)"
    )
    lines.append(header)
    if audit.get("non_english"):
        lines.append("- Text does not look English; the English phrase/structure scanners were skipped.")
        preservation = audit.get("preservation")
        if preservation:
            lines.append(_format_preservation(preservation))
        return "\n".join(lines)
    findings = audit.get("findings", [])
    if not findings:
        lines.append("- No phrase-level AI tells found.")
    for item in findings[:40]:
        suggestion = item.get("suggestion") or ""
        lines.append(
            f"- [{item['severity']}] {item['category']} line {item['line']}: \"{item['evidence']}\""
            + (f" — {suggestion}" if suggestion else "")
        )
    if len(findings) > 40:
        lines.append(f"- ... {len(findings) - 40} more finding(s) omitted.")
    flags = audit.get("flags", [])
    if flags:
        lines.append("Structure flags:")
        for flag in flags:
            lines.append(
                f"- {flag['metric']}={flag['value']} ({flag['threshold']}): {flag['detail']} {flag['suggestion']}"
            )
    metrics = audit.get("metrics") or {}
    if metrics:
        lines.append(
            "Metrics: "
            + ", ".join(
                f"{key}={metrics[key]}"
                for key in (
                    "sentence_count",
                    "word_count",
                    "sentence_burstiness",
                    "sentence_mean_len",
                    "max_staccato_run",
                    "triad_density",
                    "em_dash_per_1k",
                    "top_opener_share",
                    "participial_closer_share",
                )
                if key in metrics
            )
        )
    preservation = audit.get("preservation")
    if preservation:
        lines.append(_format_preservation(preservation))
    lines.append(
        "Next: edit only confirmed spans; keep code, quotations, names, numbers, dates, URLs and required "
        "negations/scope exact; treat soft findings as register-dependent questions."
    )
    return "\n".join(lines)


def format_ui_audit(audit: Mapping[str, Any]) -> str:
    counts = audit.get("counts", {})
    lines: list[str] = []
    path = audit.get("path") or ""
    lines.append(
        f"[Humanization] UI audit{' for ' + path if path else ''} — "
        f"{counts.get('total', 0)} finding(s) ({counts.get('hard', 0)} hard, {counts.get('soft', 0)} soft)"
    )
    findings = audit.get("findings", [])
    if not findings:
        lines.append("- No common UI slop signs found. Check direction, template fit and visual truth manually.")
    for item in findings[:50]:
        lines.append(
            f"- [{item['severity']}] {item['category']} line {item['line']}: \"{item['evidence']}\" — {item['fix']}"
        )
    if len(findings) > 50:
        lines.append(f"- ... {len(findings) - 50} more finding(s) omitted.")
    if findings:
        lines.append(
            "Next: derive the five-line direction (Product, Character, World, Moments, Signature), then fix in "
            "pass order: spacing, color, icons, copy, type, layout, details, visuals, motion. Keep real content, "
            "brand and data; never invent claims. Use mode=\"guide\" for the full checklist and tokens."
        )
    return "\n".join(lines)


def _format_preservation(preservation: Mapping[str, Any]) -> str:
    checked = preservation.get("checked", 0)
    kept = preservation.get("kept", 0)
    missing = list(preservation.get("missing") or [])
    if not missing:
        return f"Preservation: {kept}/{checked} constraints kept."
    lines = [f"Preservation: {kept}/{checked} constraints kept. Missing from the draft:"]
    for item in missing[:20]:
        lines.append(f"- {item.get('type')}: \"{item.get('value')}\"")
    if len(missing) > 20:
        lines.append(f"- ... {len(missing) - 20} more missing constraint(s).")
    return "\n".join(lines)


def humanize_request(
    payload: Mapping[str, Any],
    *,
    task_type: str | None = None,
    voice: Any = DEFAULT_VOICE,
    read_file: Callable[[str], str] | None = None,
) -> str:
    """Execute a `cardinal_humanize` request (audit or guide)."""
    mode = str(payload.get("mode") or "audit").strip().lower()
    medium = str(payload.get("medium") or "auto").strip().lower()
    preset = normalize_voice(payload.get("preset") or voice)

    if mode in {"guide", "rules", "checklist"}:
        if medium == "auto":
            if task_type in {"documentation", "document-review"}:
                medium = "writing"
            elif task_type in {"code", "code-review"}:
                medium = "ui"
            elif task_type == "media":
                medium = "media"
            else:
                medium = "writing"
        if medium == "ui":
            return build_ui_guide()
        if medium == "media":
            return build_media_guide(preset)
        if medium == "writing":
            return build_writing_guide(preset)
        return "[Humanization] Unknown medium. Use \"writing\", \"ui\" or \"media\"."

    if mode not in {"audit", "scan", "check"}:
        return "[Humanization] Unknown mode. Use \"audit\" or \"guide\"."

    text = payload.get("text")
    path = str(payload.get("path") or "").strip()
    if not isinstance(text, str) or not text.strip():
        if not path:
            return "[Humanization] Pass the text to audit in `text`, or a workspace path in `path`."
        if read_file is None:
            return "[Humanization] File reading is unavailable; pass the text in `text`."
        try:
            text = read_file(path)
        except Exception as exc:
            return f"[Humanization] Could not read {path}: {exc}"
    if len(text) > MAX_AUDIT_CHARS:
        text = text[:MAX_AUDIT_CHARS]

    requested_medium = medium
    if medium == "auto":
        if path and re.search(r"\.(?:html?|css|scss|sass|jsx|tsx|vue|svelte|astro)$", path, re.I):
            medium = "ui"
        elif path and re.search(r"\.(?:md|mdx|txt|rst|adoc|org)$", path, re.I):
            medium = "writing"
        else:
            medium = "ui" if is_ui_source(text) else "writing"
    elif medium == "media":
        medium = (
            "ui"
            if (path and re.search(r"\.(?:html?|css|scss|sass|jsx|tsx|vue|svelte|astro)$", path, re.I))
            or is_ui_source(text)
            else "writing"
        )
    if medium not in {"ui", "writing"}:
        return '[Humanization] Unknown medium. Use "writing", "ui" or "media".'

    if medium == "ui":
        result = format_ui_audit(audit_ui(text, path=path))
    else:
        default_genre = "docs" if (path.lower().endswith((".md", ".mdx", ".rst", ".adoc")) or task_type == "documentation") else "prose"
        genre = str(payload.get("genre") or default_genre).strip().lower()
        original = payload.get("original")
        include_quoted = bool(payload.get("include_quoted") or payload.get("includeQuoted"))
        audit = audit_writing(
            text,
            original=original if isinstance(original, str) else None,
            genre=genre,
            include_quoted=include_quoted,
        )
        result = format_writing_audit(audit, path=path)
    if requested_medium == "media":
        result += (
            "\nMedia next: check pronunciation, pacing, loudness and sync, probe the actual export and "
            "use mode=\"guide\", medium=\"media\" for the full voicing/audio/video/compositing checklist."
        )
    return result
