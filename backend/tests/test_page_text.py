"""A sentence that crosses a page turn is read whole, on the page where it starts."""

from app.page_text import page_narration_text

PAGES = [
    "Page one is complete.",
    "It ranks them, and then changes the model to make it",
    "better. The basic idea is simple.\n\nA new paragraph that also runs on to the",
    "__VOICE:af_bella||A Heading__HEADING_PAUSE__Body text here.",
]


def extract(_path, start, _end):
    return PAGES[start]


def text(page):
    return page_narration_text(extract, "book.pdf", page, len(PAGES))


def test_a_page_that_ends_mid_sentence_takes_the_rest_from_the_next_page():
    assert text(1) == "It ranks them, and then changes the model to make it better."


def test_the_next_page_starts_after_that_sentence():
    assert text(2).startswith("The basic idea is simple.")


def test_nothing_is_read_twice_and_nothing_is_skipped():
    words = " ".join(text(p) for p in (0, 1, 2)).split()
    original = " ".join(PAGES[:3]).split()
    assert words == original


def test_a_heading_at_the_top_of_the_next_page_is_not_pulled_back():
    assert text(2).endswith("runs on to the")
    assert text(3) == PAGES[3]


def test_a_complete_page_is_left_alone():
    assert text(0) == PAGES[0]
