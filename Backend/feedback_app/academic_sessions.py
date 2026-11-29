import re


ACADEMIC_SESSION_PERIODS = ("Jan-Jun", "Jul-Dec")
_ACADEMIC_SESSION_RE = re.compile(r"^(Jan-Jun|Jul-Dec)\s+(\d{4})$", re.IGNORECASE)


def normalize_academic_session(value):
    """Return the canonical academic session string or raise ValueError."""
    if not isinstance(value, str):
        raise ValueError("Choose Jan-Jun or Jul-Dec and a four-digit year.")

    match = _ACADEMIC_SESSION_RE.fullmatch(value.strip())
    if not match:
        raise ValueError("Academic session must be Jan-Jun YYYY or Jul-Dec YYYY.")

    period = match.group(1).title()
    year = match.group(2)
    return f"{period} {year}"
