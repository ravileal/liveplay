from __future__ import annotations

import threading

import pytest

from state_engine.cancellation import (
    CancellationRegistry,
    CancellationToken,
    create_cancellation_registry,
)


def test_register_cancels_previous_same_channel_and_key_and_keeps_other_keys() -> None:
    registry = create_cancellation_registry()
    assert isinstance(registry, CancellationRegistry)

    # BEFORE: no channels or tokens active.
    assert registry.active_channels() == []
    assert registry.active_tokens() == []

    first = registry.register("check", key="seg1", epoch_id=1)
    assert isinstance(first, CancellationToken)
    assert (first.channel, first.key, first.epoch_id) == ("check", "seg1", 1)
    assert first.is_set() is False
    assert first.cancelled is False
    assert registry.active_channels() == ["check"]
    assert registry.active_tokens("check") == [first]

    # Registering the same channel/key cancels the previous token first.
    second = registry.register("check", key="seg1", epoch_id=2)
    assert first.is_set() is True
    assert first.cancelled is True
    assert second.is_set() is False
    assert registry.active_tokens("check") == [second]

    # A different key on the same channel stays independent.
    other = registry.register("check", key="seg2", epoch_id=1)
    assert other.is_set() is False
    assert second.is_set() is False
    assert set(registry.active_tokens("check")) == {second, other}

    # Different channels coexist and are reported sorted.
    produce = registry.register("produce", key="seg1", epoch_id=1)
    assert registry.active_channels() == ["check", "produce"]
    assert registry.active_tokens("produce") == [produce]
    assert registry.active_channels() == ["check", "produce"]


def test_cancel_filters_by_channel_key_and_epoch_and_reports_exact_hits() -> None:
    registry = create_cancellation_registry()
    check_one = registry.register("check", key="seg1", epoch_id=1)
    check_two = registry.register("check", key="seg2", epoch_id=1)
    produce = registry.register("produce", key="seg1", epoch_id=1)

    # Wrong epoch or key leaves every token untouched.
    assert registry.cancel("check", key="seg1", epoch_id=2) is False
    assert registry.cancel("check", key="seg9", epoch_id=1) is False
    assert registry.cancel("missing") is False
    assert check_one.is_set() is False
    assert check_two.is_set() is False
    assert produce.is_set() is False

    # Cancel targets only the exact channel/key/epoch.
    assert registry.cancel("check", key="seg1", epoch_id=1) is True
    assert check_one.is_set() is True
    assert check_two.is_set() is False
    assert produce.is_set() is False
    assert registry.active_tokens("check") == [check_two]

    # Without key/epoch the whole channel is canceled.
    assert registry.cancel("check") is True
    assert check_two.is_set() is True
    assert produce.is_set() is False
    assert registry.active_channels() == ["produce"]
    assert registry.cancel("check") is False
    assert produce.is_set() is False


def test_release_removes_token_without_cancelling_and_cancel_token_targets_one() -> None:
    registry = create_cancellation_registry()
    first = registry.register("check", key="seg1", epoch_id=1)
    assert registry.release(first) is True
    assert registry.release(first) is False
    assert first.is_set() is False
    assert registry.active_tokens() == []
    assert registry.active_channels() == []

    second = registry.register("check", key="seg1", epoch_id=2)
    third = registry.register("check", key="seg2", epoch_id=2)
    assert second.cancel() is True
    assert second.cancel() is False
    assert second.is_set() is True
    assert third.is_set() is False
    assert registry.active_tokens("check") == [third]
    assert registry.cancel_token(third) is True
    assert registry.cancel_token(third) is False
    assert third.is_set() is True
    assert registry.active_channels() == []


def test_cancel_all_signals_every_token_and_empties_registry() -> None:
    registry = create_cancellation_registry()
    tokens = [
        registry.register("check", key="seg1", epoch_id=1),
        registry.register("produce", key="seg1", epoch_id=1),
        registry.register("serve", key="seg1", epoch_id=1),
    ]
    assert registry.active_channels() == ["check", "produce", "serve"]

    assert registry.cancel_all() == 3
    assert all(token.is_set() for token in tokens)
    assert registry.active_channels() == []
    assert registry.active_tokens() == []
    assert registry.cancel_all() == 0


def test_tokens_are_scoped_by_channel_op_and_key() -> None:
    registry = create_cancellation_registry()
    produce = registry.register(
        "produce", key="seg1", epoch_id=1, op="produce-segment"
    )
    pause = registry.register("produce", key="seg1", epoch_id=1, op="pause-worker")

    # Different ops on the same channel/key coexist without cancelling each other.
    assert produce.op == "produce-segment"
    assert pause.op == "pause-worker"
    assert produce.is_set() is False
    assert pause.is_set() is False
    assert set(registry.active_tokens("produce")) == {produce, pause}

    resume = registry.register(
        "produce", key="seg1", epoch_id=1, op="resume-worker"
    )
    assert resume.is_set() is False
    assert produce.is_set() is False
    assert pause.is_set() is False
    assert set(registry.active_tokens("produce")) == {produce, pause, resume}

    # Re-registering one op scope cancels only that op's previous token.
    produce_two = registry.register(
        "produce", key="seg1", epoch_id=2, op="produce-segment"
    )
    assert produce.is_set() is True
    assert produce_two.is_set() is False
    assert pause.is_set() is False
    assert resume.is_set() is False

    # Op-scoped cancel leaves the other ops untouched.
    assert registry.cancel("produce", key="seg1", op="pause-worker") is True
    assert pause.is_set() is True
    assert produce_two.is_set() is False
    assert resume.is_set() is False

    assert registry.cancel("produce") is True
    assert produce_two.is_set() is True
    assert resume.is_set() is True
    assert registry.active_channels() == []


def test_start_runs_with_active_signal_and_releases_on_success_or_throw() -> None:
    registry = create_cancellation_registry()
    seen: list[tuple[str, str, int, bool]] = []

    def run(context: dict) -> str:
        token = context["token"]
        assert isinstance(token, CancellationToken)
        assert token is context["token"]
        assert token.is_set() is False
        assert context["signal"] is token.signal
        seen.append(
            (
                context["channel"],
                context["key"],
                context["epoch_id"],
                context["signal"].is_set(),
            )
        )
        # DURING: token is active while the callback runs.
        assert registry.active_channels() == ["seek"]
        return "value"

    # BEFORE: empty registry.
    assert registry.active_channels() == []
    assert registry.start("seek", run, key="pos", epoch_id=3) == "value"
    assert seen == [("seek", "pos", 3, False)]
    # AFTER: synchronous success releases the token without cancelling it.
    assert registry.active_channels() == []

    def boom(_context: dict) -> None:
        assert registry.active_channels() == ["seek"]
        raise RuntimeError("boom")

    with pytest.raises(RuntimeError, match="boom"):
        registry.start("seek", boom, key="pos", epoch_id=4)
    assert registry.active_channels() == []
    assert registry.cancel("seek") is False


def test_token_wait_unblocks_when_cancelled() -> None:
    registry = create_cancellation_registry()
    token = registry.register("check", key="seg1", epoch_id=1)
    woke = threading.Event()

    def waiter() -> None:
        if token.wait(2.0):
            woke.set()

    thread = threading.Thread(target=waiter)
    thread.start()
    assert token.wait(0.01) is False
    assert token.cancel() is True
    assert woke.wait(2.0) is True
    thread.join(2.0)
    assert thread.is_alive() is False


def test_invalid_arguments_are_rejected_explicitly() -> None:
    registry = create_cancellation_registry()
    with pytest.raises(TypeError):
        registry.register(None)
    with pytest.raises(ValueError):
        registry.register("")
    with pytest.raises(TypeError):
        registry.register("check", key=5)
    with pytest.raises(ValueError):
        registry.register("check", key="")
    with pytest.raises(TypeError):
        registry.register("check", epoch_id=True)
    with pytest.raises(ValueError):
        registry.register("check", epoch_id=-1)
    with pytest.raises(TypeError):
        registry.register("produce", op=5)
    with pytest.raises(ValueError):
        registry.register("produce", op="")
    with pytest.raises(TypeError):
        registry.start("check", "not-callable")
    assert registry.cancel("") is False
    assert registry.cancel(123) is False
    assert registry.active_channels() == []
