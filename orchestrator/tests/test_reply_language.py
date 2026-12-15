"""The language of the user's message, named in an agent's language reminder (services/reply_language.py)."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services.reply_language import _INDEX, detect_language, language_reminder  # noqa: E402

GENERIC = "(Reply in the language of the user's latest message above.)"


class DetectLanguageTests(unittest.TestCase):
    def test_the_main_languages(self):
        cases = {
            "Thanks. In one sentence: what can you do for me?": "English",
            "what model are you?": "English",
            "Grazie. In una frase: cos'è un test unitario?": "Italian",
            "che modello sei ?": "Italian",
            "scrivi una funzione python che calcola il fattoriale": "Italian",
            "Gracias. En una frase: ¿qué es un test unitario?": "Spanish",
            "Merci. En une phrase : qu'est-ce qu'un test unitaire ?": "French",
            "Danke, kannst du mir das erklären?": "German",
            "Olá, você pode me ajudar com este código?": "Portuguese",
        }
        for text, lang in cases.items():
            self.assertEqual(detect_language(text), lang, text)

    def test_a_greeting_alone_is_enough(self):
        for text, lang in {"ciao": "Italian", "ciao\n": "Italian", "hola": "Spanish", "bonjour": "French", "hi": "English"}.items():
            self.assertEqual(detect_language(text), lang, text)

    def test_an_error_message_in_english_does_not_hide_the_users_language(self):
        self.assertEqual(detect_language("puoi spiegarmi questo errore: TypeError: cannot read property of undefined"), "Italian")

    def test_code_says_nothing_and_unclear_text_names_nothing(self):
        for text in ["", "ok", "REQ-001", "fix `def foo(): return the_value`", "```\nthe and is are\n```", "¿qué?", "1 + 1"]:
            self.assertEqual(detect_language(text), "", repr(text))

    def test_every_word_is_evidence_for_one_language_only(self):
        langs = list(_INDEX)
        for i, a in enumerate(langs):
            for b in langs[i + 1:]:
                self.assertFalse(_INDEX[a] & _INDEX[b], (a, b))


class ReminderTests(unittest.TestCase):
    def test_the_language_is_named_when_clear_else_the_generic_reminder(self):
        self.assertEqual(language_reminder("what can you do?", GENERIC), "(The user's latest message is in English: reply in English.)")
        self.assertEqual(language_reminder("ok", GENERIC), GENERIC)


if __name__ == "__main__":
    unittest.main()
