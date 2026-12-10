# 美森自动约课每周上限 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Add a “每周最多预约” setting that stops automatic booking for the rest of an ISO week after that week reaches the configured lesson count.

**Architecture:** Store `weeklyLessons` beside the existing `dailyLessons` rule. Default missing legacy values to `0`, meaning no weekly limit, and validate new saves as integers from 0 through 20. During each automatic round, count every qualifying lesson already observed for the same Monday–Sunday week; once the count reaches a positive limit, skip later target dates in that week without submitting another booking.

**Tech Stack:** Existing Mison React settings, plugin/backend Python validation, host-owned automatic-booking state, isolated PostgreSQL tests, and Playwright settings acceptance.

---

## Confirmed behavior

- Place the control directly below “每天最多预约” and above “取消课程后自动补约”.
- Use the same single-value slider pattern. Its range is 0–20 lessons in steps of 1; `0` displays “不限制” and means the weekly rule is disabled.
- A week is the ISO week, Monday 00:00 through Sunday 23:59 in the plugin’s Asia/Shanghai date handling. The limit does not carry unused capacity into another week.
- Count every qualifying lesson on the selected target dates: automatic bookings, manual bookings, and completed lessons. One grouped two-lesson booking counts as two lessons. Cancelled lessons already removed by the existing reconciliation do not count, so a cancelled lesson can be replaced when “取消课程后自动补约” is enabled.
- The daily rule still chooses one contiguous group. The weekly rule is an additional gate: if booking the whole daily group would exceed the week’s remaining capacity, skip that date and continue to the next date. Do not split a two-to-four-lesson group to fill a smaller remainder.
- Existing saved configurations omit the field. Reading them supplies `weeklyLessons: 0`; only an edited and saved configuration starts enforcing a positive limit. A new settings installation also starts at 0.

## File map

- Modify `backend/lele_growth/plugins/auto_booking.py`: own the persisted default, legacy normalization, and strict validation.
- Modify `plugins/mison-booking/backend/mison_booking/auto_booking.py`: accept the field in save requests and enforce it while matching dates.
- Modify `plugins/mison-booking/frontend/types.ts`, `plugins/mison-booking/frontend/auto-booking.tsx`, and `plugins/mison-booking/frontend/auto-booking-execution-settings.tsx`: carry, edit, save, and summarize the value.
- Modify `plugins/mison-booking/README.md`: document the control and counting rule.
- Test in `tests/backend/test_mison_auto_booking.py` and `tests/browser/mison_auto_booking_acceptance.cjs`.

No database migration is needed. The configuration remains one private JSON payload, and `validate_config()` fills the new field when an old payload is loaded.

### Task 1: Lock the weekly counting contract with failing backend tests

**Files:**
- Modify: `tests/backend/test_mison_auto_booking.py:23-75`
- Modify: `tests/backend/test_mison_auto_booking.py:141-148`
- Test: `tests/backend/test_mison_auto_booking.py`

- [x] **Step 1: Add validation coverage to `AutoBookingRulesTests`**

Add this test after `test_check_interval_legacy_default_and_invalid_ranges`:

```python
    def test_weekly_limit_defaults_to_unlimited_and_rejects_invalid_values(self):
        legacy = host.defaults()
        legacy.pop('weeklyLessons')
        self.assertEqual(host.validate_config(legacy)['weeklyLessons'], 0)
        self.assertNotIn('weeklyLessons', legacy)
        for value in (-1, 21, True, 1.5, None):
            with self.subTest(value=value), self.assertRaises(ApiError):
                host.validate_config({**host.defaults(), 'weeklyLessons': value})
        for value in (0, 20):
            config = {**host.defaults(), 'weeklyLessons': value}
            self.assertEqual(host.validate_config(config)['weeklyLessons'], value)
```

- [x] **Step 2: Teach the API fixture to send the current default**

In `AutoBookingApiTests.configured`, change the default setup so existing calls remain weekly-unlimited:

```python
        fields.setdefault('dailyLessons', 1)
        fields.setdefault('weeklyLessons', 0)
        fields.setdefault('rebookCancelled', True)
```

`host.defaults()` will provide the same value once Task 2 lands; this explicit line keeps every existing fixture request valid even when a test overrides `defaults()` indirectly through `changes`.

- [x] **Step 3: Add one five-day execution fixture**

Add this method to `AutoBookingApiTests` after `test_existing_manual_lesson_blocks_automatic_even_at_other_time`:

```python
    def test_weekly_limit_books_three_lessons_then_skips_remaining_weekdays(self):
        with self.connected():
            start = datetime.fromisoformat(self.day).date()
            monday = start - timedelta(days=start.isoweekday() - 1)
            days = [(monday + timedelta(days=offset)).isoformat() for offset in range(5)]
            weekdays = host.defaults()['weekdaySlots']
            for day in days:
                weekdays[str(datetime.fromisoformat(day).isoweekday())] = ['19:30']
            self.configured(dates=days, weekdaySlots=weekdays, dailyLessons=1, weeklyLessons=3)
            self.start_auto()
            self.round()
            self.assertEqual(len(self.sent), 3)
            self.assertEqual([body['dtime'] for _, body in self.sent], ['19:30'] * 3)
            self.assertEqual(self.state()['completedLessonCounts'], {day: 1 for day in days[:3]})
            self.assertEqual(set(self.state()['fulfilledDates']), set(days[:3]))

    def test_existing_lessons_consume_weekly_capacity_across_days(self):
        with self.connected():
            start = datetime.fromisoformat(self.day).date()
            monday = start - timedelta(days=start.isoweekday() - 1)
            first, second = monday.isoformat(), (monday + timedelta(days=1)).isoformat()
            self.live.append(self.fake.record(8801, first + ' 20:00'))
            weekdays = host.defaults()['weekdaySlots']
            weekdays[str(datetime.fromisoformat(second).isoweekday())] = ['19:30']
            self.configured(dates=[first, second], weekdaySlots=weekdays, weeklyLessons=1)
            self.start_auto()
            self.round()
            self.assertEqual(self.sent, [])
            self.assertEqual(self.state()['completedLessonCounts'][first], 1)
            self.assertNotIn(second, self.state()['fulfilledDates'])
```

The first test proves the requested Monday–Friday scenario. The second proves a lesson already present on another selected day consumes the same week’s capacity before a new submission.

- [x] **Step 4: Run the new tests and verify the expected red state**

Run:

```sh
LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_mison_auto_booking.AutoBookingRulesTests.test_weekly_limit_defaults_to_unlimited_and_rejects_invalid_values tests.backend.test_mison_auto_booking.AutoBookingApiTests.test_weekly_limit_books_three_lessons_then_skips_remaining_weekdays tests.backend.test_mison_auto_booking.AutoBookingApiTests.test_existing_lessons_consume_weekly_capacity_across_days -v
```

Expected: FAIL because `weeklyLessons` is not yet a recognized configuration field and the matcher has no weekly gate.

### Task 2: Persist and validate the setting

**Files:**
- Modify: `backend/lele_growth/plugins/auto_booking.py:31-114`
- Modify: `plugins/mison-booking/backend/mison_booking/auto_booking.py:55-66`
- Test: `tests/backend/test_mison_auto_booking.py`

- [x] **Step 1: Add the host default and legacy normalization**

Change `defaults()` to include the field immediately after `dailyLessons`:

```python
            'minNoticeHours': 25, 'dailyLessons': 1, 'weeklyLessons': 0, 'rebookCancelled': True,
```

Extend `normalize_config()` so old stored payloads gain the unlimited value without rewriting unrelated fields:

```python
        if 'weeklyLessons' not in value:
            value['weeklyLessons'] = 0
```

This runs for both stored state and incoming validation. A stored payload is therefore readable before its owner opens and saves the new control.

- [x] **Step 2: Validate the integer range**

In `validate_config()`, unpack the new positional value in `defaults()` order:

```python
    teachers, dates, weekdays, notice, daily, weekly, rebook, interval, sleep, notification_config = (value[key] for key in defaults())
```

Add the range check directly after the daily-limit check:

```python
    require(type(weekly) is int and 0 <= weekly <= 20, 400, '每周预约节数应为0至20的整数。', 'VALIDATION_ERROR')
```

`type(weekly) is int` intentionally rejects booleans. Zero remains valid and means unlimited.

- [x] **Step 3: Accept the field through the plugin save boundary**

In `plugins/mison-booking/backend/mison_booking/auto_booking.py`, add `'weeklyLessons'` to `fields` immediately after `'dailyLessons'`. The existing exact-set check then rejects both a missing new field and an unknown extra field, while host validation supplies the missing value for genuinely old stored configuration.

- [x] **Step 4: Run the validation test**

Run:

```sh
LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_mison_auto_booking.AutoBookingRulesTests.test_weekly_limit_defaults_to_unlimited_and_rejects_invalid_values tests.backend.test_mison_auto_booking.AutoBookingRulesTests.test_configuration_rejects_duplicates_and_invalid_sleep_and_weekdays -v
```

Expected: PASS. The execution tests remain expected to fail until Task 3.

### Task 3: Enforce the week gate before choosing another date

**Files:**
- Modify: `plugins/mison-booking/backend/mison_booking/auto_booking.py:304-365`
- Modify: `plugins/mison-booking/backend/mison_booking/auto_booking.py:565-620`
- Test: `tests/backend/test_mison_auto_booking.py`

- [x] **Step 1: Add a pure weekly-capacity helper below `completed_lesson_counts`**

```python
def week_start(day):
    value = datetime.fromisoformat(day).date()
    return (value - timedelta(days=value.weekday())).isoformat()


def weekly_limit_reached(config, counts, day, additional=0):
    limit = config.get('weeklyLessons', 0)
    if not limit:
        return False
    start = week_start(day)
    end = (datetime.fromisoformat(start).date() + timedelta(days=6)).isoformat()
    used = sum(count for booked_day, count in counts.items() if start <= booked_day <= end)
    return used + additional > limit
```

`counts` is the existing date-to-lesson map. It includes lessons already present in `holds` and confirmed ledger receipts that are not duplicated there. A zero or absent limit returns false immediately, preserving all current installations.

- [x] **Step 2: Skip a full date before inspecting its teachers**

Inside `matching()`, calculate the count once after consolidation and before handling each date:

```python
        if not cursor.get('consolidated'):
            consolidate(context, state, cursor)
        lesson_counts = completed_lesson_counts(state, cursor)
```

At the top of the `while` loop, after resolving `day` and `slots`, add:

```python
        if weekly_limit_reached(config, lesson_counts, day):
            cursor['dateIndex'] += 1
            cursor['teacherIndex'] = 0
            continue
```

Do not add the skipped day to `occupied` or `fulfilledDates`: those mean the date itself has a booking or is otherwise closed. A weekly skip must leave a later cancellation able to reopen capacity in the same week.

- [x] **Step 3: Reject a daily group that would cross the weekly boundary**

After the existing daily-capacity check and after `count = config.get('dailyLessons', 1)`, add:

```python
            if weekly_limit_reached(config, lesson_counts, day, count):
                cursor['dateIndex'] += 1
                cursor['teacherIndex'] = 0
                continue
```

This handles the current model where one date is booked as one contiguous group. For example, a weekly limit of 3 and a daily setting of 2 books one two-lesson date, then skips another two-lesson date because one remaining lesson cannot hold that complete group. A one-lesson date can still use that remaining lesson.

- [x] **Step 4: Keep the host’s pre-send guard aligned**

In `backend/lele_growth/plugins/auto_booking.py`, extend the `autoBooking.prepare` guard after the existing daily length check. It cannot reconstruct upstream inventory, but it must reject a candidate whose already recorded completed counts cannot accept the candidate:

```python
        counts = dict(state.get('completedLessonCounts', {}))
        counts[pending['date']] = max(counts.get(pending['date'], 0), len(times))
        require(not auto_booking_weekly_limit_reached(state['config'], counts, pending['date']),
                409, '本周预约节数已达上限。', 'AUTO_BOOKING_CHANGED')
```

Put the helper in the host module, using the same Monday–Sunday calculation as Step 1, rather than importing the plugin worker module into the host. The worker remains responsible for counting the live inventory; this guard prevents a stale candidate from being sent after recorded capacity has changed.

- [x] **Step 5: Run the execution tests**

Run:

```sh
LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_mison_auto_booking.AutoBookingApiTests.test_weekly_limit_books_three_lessons_then_skips_remaining_weekdays tests.backend.test_mison_auto_booking.AutoBookingApiTests.test_existing_lessons_consume_weekly_capacity_across_days tests.backend.test_mison_auto_booking.AutoBookingApiTests.test_two_lessons_require_one_contiguous_pair_and_disabled_rebook_keeps_day_closed -v
```

Expected: PASS. The existing two-lesson test confirms the default zero weekly value does not change current booking or cancellation behavior.

### Task 4: Add the settings control and saved summary

**Files:**
- Modify: `plugins/mison-booking/frontend/types.ts:183-203`
- Modify: `plugins/mison-booking/frontend/auto-booking-execution-settings.tsx:211-241`
- Modify: `plugins/mison-booking/frontend/auto-booking.tsx:31-70`
- Modify: `plugins/mison-booking/frontend/auto-booking.tsx:318-338`
- Modify: `plugins/mison-booking/frontend/auto-booking.tsx:550-561`
- Modify: `plugins/mison-booking/README.md:15-25`
- Test: `tests/browser/mison_auto_booking_acceptance.cjs:1100-1165`

- [x] **Step 1: Extend the frontend contract**

Add `weeklyLessons: number` immediately after `dailyLessons` in `AutoBookingConfig`. `AutoBookingSaveRequest` inherits it automatically.

In `editableKey`, include `config.weeklyLessons` immediately after `config.dailyLessons`, so changing only the weekly slider enables “保存设置”.

In `normalizeConfig`, add:

```typescript
    dailyLessons: config.dailyLessons ?? 1,
    weeklyLessons: config.weeklyLessons ?? 0,
```

This displays an old server response as unlimited instead of leaving the slider uncontrolled.

- [x] **Step 2: Render the slider below the daily slider**

In `AutoBookingExecutionSettings`, insert this block between the daily rule separator and the rebooking switch:

```tsx
            <BookingRuleSlider
              id={`${prefix}-weekly`}
              label="每周最多预约"
              value={value.weeklyLessons}
              min={0}
              max={20}
              unit={value.weeklyLessons ? "节" : "不限制"}
              disabled={disabled}
              onChange={(weeklyLessons) => onChange({ ...value, weeklyLessons })}
            />
            <Separator />
```

The existing `BookingRuleSlider` already renders the current value and uses one-step keyboard and pointer changes. With the conditional unit, its output reads “0 不限制” at the default and “3 节” for the requested example. No new CSS is required: the rule card is already a vertical group and stacks below 700px.

- [x] **Step 3: Include it in the one page-level save and dashboard summary**

Add `weeklyLessons: draft.weeklyLessons` to the `pendingSave` body immediately after `dailyLessons`. Do not create another request or operation ID; the existing uncertain-save retry must resend the complete original body.

Change the dashboard summary sentence to:

```typescript
                  ? `每日 ${config.dailyLessons} 节 · 每周 ${config.weeklyLessons ? `${config.weeklyLessons} 节` : "不限制"} · 提前 ${config.minNoticeHours} 小时 · 检查时间 ${checkWindowLabel(config.sleep)} · ${config.rebookCancelled ? "取消后补约" : "取消后不补约"}`
```

- [x] **Step 4: Update the browser acceptance at the existing slider checkpoint**

After raising the daily slider to 2 and before toggling rebooking, add:

```javascript
      const weekly = editor.getByRole("slider", { name: "每周最多预约", exact: true })
      assert.equal(await weekly.getAttribute("aria-valuenow"), "0")
      await weekly.press("ArrowRight")
      await weekly.press("ArrowRight")
      await weekly.press("ArrowRight")
      assert.equal(await weekly.getAttribute("aria-valuenow"), "3")
      assert.match(await weekly.getAttribute("aria-valuetext"), /^3/)
```

After the saved fixture assertions, add:

```javascript
      assert.equal(fixture.config.weeklyLessons, 3)
```

The test fixture must accept and echo this field in its auto-booking configuration object. If its initial object is explicit, set `weeklyLessons: 0` there before interaction.

- [x] **Step 5: Document the user-facing rule**

Update the automatic-booking paragraph in `plugins/mison-booking/README.md` so “每天最多可设置 1–4 节” is followed by:

```markdown
每周最多预约默认为不限制，可设置0–20节。按周一至周日统计已选目标日期上的自动预约、手动预约和已上课程；达到正数上限后，本周其余目标日期不再提交。每日仍按连续课时成组提交，不拆开一组去填满周上限的零头。
```

Also add “每周最多预约” to the settings-layout sentence where it lists the single-value sliders.

- [x] **Step 6: Run the frontend checks**

Run:

```sh
npm run check:mison
npm run test:mison:settings
```

Expected: both PASS. The settings acceptance must show the slider moving from 0 to 3 and the saved configuration containing `weeklyLessons: 3`.

### Task 5: Verify the complete rule together

**Files:**
- Test: `tests/backend/test_mison_auto_booking.py`
- Test: `tests/browser/mison_auto_booking_acceptance.cjs`

- [x] **Step 1: Run the focused automatic-booking backend file**

Run:

```sh
LELE_TEST_CONFIG=data/testing/backend/config.json PYTHONPATH=backend .venv/bin/python -m unittest tests.backend.test_mison_auto_booking -v
```

Expected: PASS, including all pre-existing daily-limit, cancellation, ledger, and legacy-save tests.

- [x] **Step 2: Build and rerun the settings browser acceptance**

Run:

```sh
npm run plugin:build -- mison-booking
npm run test:mison:settings
```

Expected: PASS. The plugin build must succeed with the new field in the frontend bundle, and the settings page must retain one save operation for the whole draft.

- [x] **Step 3: Review the resulting behavior against the request**

Confirm all of these statements from the code and tests before delivery:

- Monday through Friday can each be selected while the weekly control is 3.
- The first three qualifying one-lesson bookings are submitted.
- Thursday and Friday produce no additional upstream booking request.
- A lesson already booked or completed on an earlier selected day counts toward the same Monday–Sunday total.
- Zero preserves today’s unlimited weekly behavior for both old stored settings and new untouched settings.
