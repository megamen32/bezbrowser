import runpy
from pathlib import Path
import unittest

step = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/linux-extension-remove.py"))


class ControlSelection(unittest.TestCase):
    def test_select_unambiguous_control(self):
        for rows, named, expected in [
            ([], [], None),
            ([("Remove extension", "id")], [("Remove extension", "fallback")], "id"),
            ([(" Удалить расширение ", "id")], [], "id"),
            ([("Supprimer l’extension", "id")], [("Remove extension", "other")], None),
            ([("Remove extension", "a"), ("Remove extension", "b")], [], None),
            ([], [("Open Chrome Web Store", "other"), ("Remove extension", "fallback")], "fallback"),
            ([], [("Удалить расширение", "fallback")], "fallback"),
            ([], [("Supprimer l’extension", "unsupported")], None),
            ([], [("Remove extension", "a"), ("Remove extension", "b")], None),
        ]:
            with self.subTest(rows=rows, named=named):
                self.assertEqual(step["detail_action"](rows, named), expected)

    def test_confirm_only_a_unique_button_and_accept_dismissal_only_after_dispatch(self):
        for count, pressed, expected in [
            (0, False, "stop"),
            (0, True, "dismissed"),
            (1, False, "press"),
            (1, True, "press"),
            (2, False, "stop"),
            (2, True, "stop"),
        ]:
            with self.subTest(count=count, pressed=pressed):
                self.assertEqual(step["confirmation_decision"](count, pressed), expected)


if __name__ == "__main__":
    unittest.main()
