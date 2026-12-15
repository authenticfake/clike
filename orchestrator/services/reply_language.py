"""The language of the user's message, to name it in an agent's language reminder.

A model follows the language of its instructions and of earlier turns more than a generic "reply in the user's
language"; a small local model mixes languages unless the language is named. Naming it needs no model: the
common words of the main languages tell them apart. When the words do not make the language clear (a short
message, code only, a language not listed), nothing is named and the generic reminder stays.
"""

from __future__ import annotations

import re

# Frequent words and greetings: articles, pronouns, prepositions, auxiliaries, question words. A word that is
# also common in another of these languages ("come", "il", "non", "que", "para", "do", "as"…) is left out, and
# any word in two lists is dropped below, so every hit is evidence for one language only.
_WORDS = {
    "English": """the and is are you your what how why can could would should this that these with for from
        have has not please thanks thank hello hi hey which when where does it's i'm i've don't there their
        about into make write explain show""",
    "Italian": """della delle degli che sono puoi cosa perché perche grazie ciao buongiorno questo questa
        questi quello quella nel nella anche vorrei fammi dimmi spiegami scrivi crea hai ho alla allo sul
        sulla quale quali gli è cos'è sei posso voglio mio mia tuo tua ciò però più""",
    "Spanish": """los las eres puedes qué cómo porqué gracias hola buenos esto estos ese también quiero
        dime explícame escribe tengo tienes muy pero cuál cuáles una""",
    "French": """les des du est sont vous peux pouvez quoi comment pourquoi merci bonjour salut ceci cette
        ces avec pour aussi je j'ai c'est qu'est s'il plaît voudrais explique écris crée mon mes votre une
        dans sur quel quelle""",
    "German": """der und ist sind du sie kannst können wie warum danke hallo guten dieser diese dieses mit
        für auch nicht bitte ich möchte erkläre schreibe erstelle ein eine mein meine welche""",
    "Portuguese": """dos você pode podes porquê obrigado obrigada olá oi isto este também quero explique
        escreva crie tenho uma não muito qual quais""",
}
_SEEN: dict = {}
for _lang, _words in _WORDS.items():
    for _w in _words.split():
        _SEEN.setdefault(_w, set()).add(_lang)
_INDEX = {lang: frozenset(w for w in words.split() if len(_SEEN[w]) == 1) for lang, words in _WORDS.items()}
_TOKEN = re.compile(r"[a-zà-ÿ']+")
# How sure the words must be: enough hits, and clearly more than the runner-up.
_MIN_HITS = 2
_MARGIN = 2.0
# A greeting alone is enough (a whole message such as "ciao" or "hola").
_GREETINGS = {"ciao": "Italian", "buongiorno": "Italian", "hola": "Spanish", "bonjour": "French",
              "salut": "French", "hallo": "German", "olá": "Portuguese", "hello": "English", "hi": "English"}


def detect_language(text: str) -> str:
    """The language's English name, or "" when the words do not make it clear."""
    # code spans say nothing about the language the user writes in
    prose = re.sub(r"```.*?```|`[^`]*`", " ", str(text or ""), flags=re.S).lower()
    tokens = _TOKEN.findall(prose)
    if not tokens:
        return ""
    scores = {lang: sum(t in words for t in tokens) for lang, words in _INDEX.items()}
    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    (best, top), (_, second) = ranked[0], ranked[1]
    if top >= _MIN_HITS and top >= _MARGIN * second:
        return best
    if len(tokens) <= 3:
        for t in tokens:
            if t in _GREETINGS:
                return _GREETINGS[t]
    return ""


def language_reminder(latest_user_message: str, generic: str) -> str:
    """The reminder after the user's turn: the language named when it is clear, else the generic one."""
    lang = detect_language(latest_user_message)
    return f"(The user's latest message is in {lang}: reply in {lang}.)" if lang else generic
