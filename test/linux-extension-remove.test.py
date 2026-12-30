import runpy
from pathlib import Path
import unittest

step = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/linux-extension-remove.py"))


class ControlSelection(unittest.TestCase):
    def test_select_unambiguous_control(self):
        for rows, named, expected in [
            ([], [], None),
            (["id"], ["label"], "id"),
            ([], ["label"], "label"),
            (["a", "b"], ["label"], None),
            ([], ["a", "b"], None),
        ]:
            with self.subTest(rows=rows, named=named):
                self.assertEqual(step["detail_action"](rows, named), expected)


if __name__ == "__main__":
    unittest.main()
