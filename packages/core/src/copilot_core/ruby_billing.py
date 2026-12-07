"""Billing authority shared by wallet display and interview authorization."""

import re
from urllib.parse import urlsplit

PAYER_BINDINGS = """
select substring(subject from 6) as member from app.identities
where user_id=$1 and provider='career_os' and subject like 'user:_%'
union
select external_id from app.integrations where user_id=$1 and provider='career_os'
  and status='active' and external_kind='user' and nullif(external_id,'') is not null
"""


def billing_origin_valid(origin: str) -> bool:
    try:
        url = urlsplit(origin)
        return (
            url.scheme == "https"
            and bool(url.hostname)
            and url.username is None
            and url.password is None
            and url.path in {"", "/"}
            and not re.search(r"[\s\\?#]", origin)
        )
    except ValueError:
        return False
