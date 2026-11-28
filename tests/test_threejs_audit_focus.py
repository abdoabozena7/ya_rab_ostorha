"""Fixture checks at the decoded-box boundary (no model runtime required)."""

import unittest

from backend.threejs.vision_tracking import merge_view_detections


def person(box, confidence):
    return {"classId": 0, "box": box, "confidence": confidence}


def observed_person(box, confidence):
    return {"label": "person", "box": box, "confidence": confidence}


class FocusFootpointAuditTests(unittest.TestCase):
    def test_audit_05_intact_footpoint(self):
        full = ([person([330, 210, 370, 310], .54)], (0, 0))
        # Same 40 px width and top, but only 60 of the 100 px height is in focus.
        focus = ([person([170, 120, 210, 180], .96)], (160, 90))
        expected = [observed_person([330, 210, 370, 310], .54)]
        for views in ((full, focus), (focus, full)):
            with self.subTest(offsets=[offset for _, offset in views]):
                self.assertEqual(merge_view_detections(views, 640, 360), expected)

    def test_audit_05_only_focus_boxes_with_a_supported_bottom_are_observations(self):
        focus = [
            person([34.5, 120, 59.5, 179.9], .72),
            person([208, 120, 234, 180], .97),
        ]
        self.assertEqual(merge_view_detections([(focus, (160, 90))], 640, 360), [
            observed_person([194.5, 210, 219.5, 269.9], .72),
        ])

    def test_audit_05_distinct_cross_view_people_can_overlap(self):
        full = ([person([260, 130, 300, 230], .59)], (0, 0))
        for local_box, image_box in (
            ([112, 40, 152, 140], [272, 130, 312, 230]),
            ([100, 67, 140, 167], [260, 157, 300, 257]),
        ):
            with self.subTest(image_box=image_box):
                focus = ([person(local_box, .83)], (160, 90))
                self.assertCountEqual(merge_view_detections([full, focus], 640, 360), [
                    observed_person([260, 130, 300, 230], .59),
                    observed_person(image_box, .83),
                ])

    def test_audit_05_cross_view_match_does_not_consume_a_second_person(self):
        full = [
            person([260, 130, 300, 230], .60),
            person([267, 136, 307, 236], .78),
        ]
        focus = [person([101, 40, 141, 140], .85)]
        self.assertCountEqual(merge_view_detections([(full, (0, 0)), (focus, (160, 90))], 640, 360), [
            observed_person([261, 130, 301, 230], .85),
            observed_person([267, 136, 307, 236], .78),
        ])

    def test_audit_05_fixed_focus_can_share_the_full_view_origin(self):
        full = [person([10, 20, 20, 32.5], .55)]
        focus = [person([10, 20, 20, 32], .96)]
        self.assertEqual(merge_view_detections([(full, (0, 0)), (focus, (0, 0))], 32, 33), [
            observed_person([10, 20, 20, 32.5], .55),
        ])
