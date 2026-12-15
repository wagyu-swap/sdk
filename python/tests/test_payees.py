from __future__ import annotations

import pytest

from wagyu_sdk import equal_shares


def test_equal_shares_split_the_whole_into_integers_the_remainder_to_the_first_ones() -> None:
    assert equal_shares(1) == [10_000]
    assert equal_shares(2) == [5000, 5000]
    assert equal_shares(3) == [3334, 3333, 3333]
    assert equal_shares(7) == [1429, 1429, 1429, 1429, 1428, 1428, 1428]
    for count in range(1, 101):
        shares = equal_shares(count)
        assert len(shares) == count
        assert sum(shares) == 10_000
        assert max(shares) - min(shares) <= 1


def test_equal_shares_leave_the_route_limit_to_the_quote() -> None:
    assert len(equal_shares(16)) == 16
    assert equal_shares(10_000) == [1] * 10_000


@pytest.mark.parametrize("count", [0, -1, 1.5, True, "3", 10_001])
def test_equal_shares_refuse_a_count_that_is_not_an_integer_from_1_to_10000(count: object) -> None:
    with pytest.raises(ValueError, match="count must be an integer from 1 to 10000"):
        equal_shares(count)  # type: ignore[arg-type]
