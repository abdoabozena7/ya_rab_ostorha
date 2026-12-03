"""Stateless multi-view geometric fusion for full-frame and center-crop detections.

Importing this module requires zero third-party packages (`python -S` safe).
Each image uses its full view and one fixed central half-width/half-height crop
(320x180 at 640x360). Crop-clipped pedestrian bottoms are rejected so pinhole
ground projection never treats a crop border as a person's footpoint.
"""


def focus_region(width, height):
    """Return `(x, y, crop_width, crop_height)` for the fixed central half-view, or None."""
    crop_width, crop_height = max(32, width // 2), max(32, height // 2)
    if (crop_width, crop_height) == (width, height):
        return None
    return (width - crop_width) // 2, (height - crop_height) // 2, crop_width, crop_height


def _box_iou(a, b):
    intersection = (
        max(0, min(a[2], b[2]) - max(a[0], b[0]))
        * max(0, min(a[3], b[3]) - max(a[1], b[1]))
    )
    union = (
        (a[2] - a[0]) * (a[3] - a[1])
        + (b[2] - b[0]) * (b[3] - b[1])
        - intersection
    )
    return intersection / union if union > 0 else 0


def _similar_footpoints(a, b):
    width = min(a[2] - a[0], b[2] - b[0])
    height = min(a[3] - a[1], b[3] - b[1])
    center_shift = abs((a[0] + a[2]) - (b[0] + b[2])) / 2
    return center_shift <= width / 5 and abs(a[3] - b[3]) <= height / 5


def _duplicate_person_indices(ranked):
    people = [
        (index, source, finding["box"])
        for index, (source, finding) in enumerate(ranked)
        if finding["label"] == "person"
    ]
    pairs = []
    for position, (first, source, box) in enumerate(people):
        for second, other_source, other_box in people[position + 1:]:
            if source == other_source:
                continue
            overlap = _box_iou(box, other_box)
            if overlap > 0.45 and _similar_footpoints(box, other_box):
                pairs.append((overlap, first, second))

    # Match the strongest geometric pairs one-to-one, then keep the observed higher score.
    matched, duplicates = set(), set()
    for _, first, second in sorted(pairs, key=lambda pair: pair[0], reverse=True):
        if first not in matched and second not in matched:
            matched.update((first, second))
            duplicates.add(second)
    return duplicates


def merge_view_detections(views, width, height):
    """Map decoded boxes to full pixels without using the crop edge as a person's foot."""
    region = focus_region(width, height)
    candidates = []
    for source, (findings, (offset_x, offset_y)) in enumerate(views):
        offset = (offset_x, offset_y)
        # If both views start at (0, 0), the worker lists the full view first.
        is_focus = (
            region is not None
            and offset == region[:2]
            and (offset != (0, 0) or source == 1)
        )
        view_bottom = offset_y + region[3] if is_focus else height
        for finding in findings:
            class_id = finding["classId"]
            if class_id not in (0, 1, 2, 3, 5, 7):
                continue
            box = finding["box"]
            mapped = [
                round(max(0, min(width, box[0] + offset_x)), 1),
                round(max(0, min(height, box[1] + offset_y)), 1),
                round(max(0, min(width, box[2] + offset_x)), 1),
                round(max(0, min(height, box[3] + offset_y)), 1),
            ]
            if mapped[2] <= mapped[0] or mapped[3] <= mapped[1]:
                continue
            # The result format has no per-box flag for an unsupported footpoint.
            if class_id == 0 and view_bottom <= mapped[3] and view_bottom < height:
                continue
            candidates.append((source, {
                "box": mapped,
                "label": "person" if class_id == 0 else "vehicle",
                "confidence": finding["confidence"],
            }))

    ranked = sorted(candidates, key=lambda candidate: candidate[1]["confidence"], reverse=True)
    duplicates = _duplicate_person_indices(ranked)
    kept = []
    for index, (_, finding) in enumerate(ranked):
        if index in duplicates:
            continue
        if finding["label"] == "vehicle" and any(
            other["label"] == "vehicle" and _box_iou(other["box"], finding["box"]) > 0.45
            for other in kept
        ):
            continue
        kept.append(finding)
    return kept[:30]
