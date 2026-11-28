# النماذج المحلية وحدودها — Grand Metro City v5

هذه النماذج تُستخدم في لعبة Three.js محلية. مدخل الرؤية هو صورة **مرسومة
داخل اللعبة**، وليست كاميرا أو معايرة أو اعتماد سلامة للطريق الحقيقي.

## فهم اللغة في التليفون

- [Qwen3-4B-Instruct-2507](https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507)، بترخيص Apache 2.0. الملف المستخدم هو [نسخة GGUF Q4_K_M من Unsloth](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF) عند revision `a06e946bb6b655725eafa393f4a9745d460374c9`؛ SHA256: `3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597`.
- استدلال محلي عبر [llama.cpp](https://github.com/ggml-org/llama.cpp) إصدار `b11146`، ملف Windows Vulkan مثبت ببصمة `55a378aa095b466979d85075234f66d7655c7a7483222af0c006c0e55b4d7bd6`.
- `python tools/setup_nlp.py` ينزل الملفين ويتحقق من بصمتهما. `python tools/start_nlp.py` يشغّل النموذج على `127.0.0.1:8081`؛ يعمل بجانب `python -m backend.threejs.server`. يعمل `--cpu` بلا Vulkan بسرعة أقل. النموذج اختياري وغير متعقّب في Git؛ أزرار الوجهات لا تحتاج إليه.
- `GET /api/nlp/health` يتحقق من هوية النموذج الجاري. `POST /api/intent` يقبل `text` و`environment` و`history`، ثم يرجع `action` و`destination` و`message` و`model` و`latencyMs`. يرفض الوجهات خارج القائمة، ولا يأخذ الإحداثيات من النموذج. التليفون وحده يرسل أمر الحركة إلى `World` بعد مطابقة المعرّف بقائمة الأماكن.
- `python tools/evaluate_nlp.py` يختبر 24 جملة فعلية، وآخر تقرير محلي 20/24 في `output/nlp-evaluation.json`. المجموعة صارت **مجموعة ضبط ورجوع** بعد تحسين التعليمات عليها. مجموعة الـ16 جملة سجلت 10/16 بعد تغيير لغة الرد، لكنها استُخدمت أثناء تعديل التعليمات ولم تعد مستقلة. مجموعة جديدة من 14 جملة لم تُستخدم في الضبط سجلت **7/14** في `output/nlp-holdout-2026-09-27.json`؛ لتكرارها: `python tools/evaluate_nlp.py --cases tests/fixtures/nlp-holdout-2026-09-27.json --report output/nlp-holdout-2026-09-27.json`. أخفق النموذج في فهم خدمة علاج ضمنية، طلب قطار وكورنيش، حكاية ماضية، وطلب مكان غير موجود في المختبر. لا يمكن اعتماد التليفون بوصفه فهمًا موثوقًا بعد.

## الأصول المرئية النشطة

- يبدأ `src/main.js` بـ`metro`، إصدار المدينة `5`، وتضاريس `cairo-flyover-v2`
  وكثافة `cairo-dense-v1` (**128 مركبة و280 شخصًا**). ملف Grand Metro v5 السابق
  (**68/190**) موجود كملف إعداد أخف، وليس بدء التشغيل الحالي.
- السيارة الافتراضية **King Long · Microbus** (`king-long-microbus`) تُبنى
  برمجيًا في `src/render/king-long-model.js`. السيارة `jetour-t2` بديل قابل
  للاختيار من `src/render/suv-model.js`. لا تستخدم أي منهما ملف GLB للسيارة.
- أشكال المرور والتكاتك والدوريات في Metro من `src/render/unified-traffic-model.js`،
  مع بدائل مبسّطة حسب المسافة. الشخصيات المفصّلة الأربع تُرجع إلى
  [Microsoft Rocketbox](https://github.com/microsoft/Microsoft-Rocketbox):
  `assets/models/people/{man-polo,man-jacket,woman-shirt,woman-jacket}.glb`.
  يُبدّل `WorldView` إلى بدائل أبسط للأشخاص الأبعد؛ ليس كل جسم في RGB مجسمًا مفصّلًا.
- واجهات القاهرة والطرقات والتفاصيل والأسطح الحديثة تُولّد في `src/render/`.
  إضاءة وانعكاسات المواد تستخدم [Urban Alley 01 من Poly Haven](https://polyhaven.com/a/urban_alley_01)
  ‏(CC0 HDR 1K)، لا كخلفية مرئية. قد يظهر `market-produce.glb` عند موقع كشك
  قريب. سجل [النسب والماركات](../../public/assets/ATTRIBUTION.md) يفصل الأصول النشطة عن المحفوظة.

أصول مؤرشفة أو لمشاهد أخرى: `player-concept.glb` (Khronos)، سيارة Quaternius،
ملف `microbus.glb` القديم من Poly by Google، ملفات مرور 3DAssets.dev وملفات
التكاتك GLB، وشخصيات Quaternius القديمة. مجموعة خامات الطرق من Poly Haven
موجودة لملفات المشاهد الأقدم؛ V5 يبني خامات الطرق الإجرائية. راجع
[assets/LICENSES.md](../../assets/LICENSES.md) للإصدارات والتراخيص الأصلية.

## الرؤية من صورة الكاميرا

- [YOLOX-Tiny الرسمي](https://github.com/Megvii-BaseDetection/YOLOX/blob/main/demo/ONNXRuntime/README.md)،
  إصدار ONNX `0.1.1rc0` بترخيص [Apache 2.0](https://github.com/Megvii-BaseDetection/YOLOX/blob/main/LICENSE)،
  **متعقّب في Git** في `.cache/models/cv/yolox_tiny.onnx` ‏(20,219,662 بايت).
  SHA-256: `427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7`.
- `backend/threejs/vision_tracking.py` يتحقق من البصمة ويشغّل
  `CPUExecutionProvider` بخيطين داخل العامل المثبّت. يستقبل JPEG ‏640×360
  من الكاميرا الأمامية مع معايرتها وقياسات العربة الذاتية وهوية الإطار.
  يعالج الصورة الكاملة وقصًا مركزيًا ثابتًا ‏(320×180)، ثم يدخلهما إلى النموذج
  بحجم 416×416 (‏OpenCV BGR، قيمة حشو 114، عتبة الثقة 0.32 وNMS عند 0.45).
  يدمج الصناديق في إحداثيات الصورة الأصلية للفئتين `person` و`vehicle`.
- تعرض واجهة الكاميرا نتيجة الإطار المطابق من `/api/vision/state`. في نمط
  القيادة البصرية يمكن للتنبؤ من حركة مرئية حديثة تعديل السرعة أو طلب الفرملة؛
  يبقى حارس المدى المستقل منفصلًا. لا تُرسل حالة المارة أو مساراتهم الحقيقية
  إلى النموذج. `backend/threejs/detector.py` يضم المعالجة الأساسية ومسار
  العرض القديم `/api/detections`، وليس بديلًا عن عامل `/api/vision/*`.
- نموذج COCO لا يتضمن فئة حائط أو حاجز أو توكتوك. لا توجد نتيجة دقة أو زمن
  فرملة مستقلّة ومكتملة لملف Metro الحالي. انظر
  [منهجية التقييم المقترن](../VISION_FIRST.md#held-out-metro-measurement-audit-38).

## سياسة Chase وفصل التطوير عن الإصدار (audit #7)

سياسة PPO الحالية `public/threejs/pako-chase-ppo.json` بمدخل
`dispatch-route-v2` (5 تحديثات و2,951 انتقالًا) والبصمة:
`181705df35baa1c9cee3a9b78a2ab231c5c25123deb1a1aa76c171486a148608`.
`src/main.js` يتحقق من البصمة وإصدار الملاحظة عبر
`config/pako-release-policies.json`. لا يوجد `src/rl/pako-policy-release.js`.
وجود السياسة في القائمة يسمح بالتشغيل، ولا يثبت تفوّقها. السياسة تأخذ
ملاحظات محاكاة وقياسات مدى ومسارًا، لا صور RGB.

`tools/train-pako-city-chase.mjs` يكتب مرشح التطوير وتقريره في مجلد جديد
تحت `output/pako-city-chase-development/` فقط. `tools/evaluate-metro-pursuit.mjs`
له أمران منفصلان، `evaluate` و`verify-release` (انظر `--help`). يستخدم
بصمتي التقسيم المحجوب الأصلي وإيصال حيازته بحثًا عن التطابق التام، ثم يقارن
المرشح والموجود حاليًا والمخطط دون PPO على نفس افتتاحيات Metro v5
والـMicrobus والسكان الافتراضيين، في `World` ومحرك القيادة نفسهما دون متصفح.
تظل حصص البذور الأصلية ثابتة؛ لا تستخدم تسميات الكثافة فيها إعدادات v4 القديمة.

- المطلوب: هروب مؤهّل **22/36** على Level 3 و**11/36** على Level 5،
  وتحسن **5 نقاط مئوية** على الأقل في الهروب المؤهّل بلا اصطدام مقارنةً
  **بكلٍ** من المخطط والسياسة الحالية عبر الـ108 حالة، دون أخطاء تنفيذ.
- الإيصال يربط البايتات والبصمات الحالية للمصدر والمرشح والسياسة الحالية
  والملف الفعلي للمشهد والسيارة والتقسيم؛ يعيد `verify-release` التقييم
  ويطابق القياسات بدل الوثوق بإحصاءات مُدّعاة. الأمر للقراءة فقط ويطبع
  اقتراح قائمة، لا يعدل السياسة أو القائمة. يتطلب تغيير القائمة مراجعة
  مستقلة في مسار الإصدار؛ التعديل اليدوي للقائمة ليس مغطّى بفحص المتصفح.
- لا يوجد إيصال مُسجّل حالي لهذه المقارنة الكاملة. تقارير التطوير وإيصال
  حيازة البذور ليسا قبولًا، ولا يثبت تشغيل قصير تحسنًا في الهروب.

لا يُنفَّذ OCR من الصور. كاشف الأجسام تجريبي وغير صالح وحده لمنع الحوادث.
راجع [سجل الهدف](SIMULATION_GOAL.md) للمتطلبات التاريخية المفتوحة.
