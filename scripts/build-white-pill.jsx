/*
 * Bol Studio — White Pill MOGRT Generator (After Effects ExtendScript, ES3)
 *
 * Run ONCE on any machine with After Effects (File -> Scripts -> Run Script File...).
 * Builds a locked "White Pill" comp with:
 *   - Pure white rounded rectangle that auto-sizes to any caption (sourceRectAtTime)
 *   - Crisp black centered text (#0B0C0E) with slow word-by-word reveal
 *   - Gentle fade in/out expressions (adapts automatically to clip duration)
 *   - Essential Graphics panel populated with ONLY "Caption Text"
 *
 * After running (takes ~2 seconds):
 *   1. In Essential Graphics, click "Edit Properties" next to "Caption Text"
 *      and check "Enable Custom Font Selection" (optional: Font Size Adjustment).
 *   2. Click "Export Motion Graphics Template..." and save as "White Pill.mogrt".
 *   3. Send "White Pill.mogrt" back — drop it in mogrts/ and run scripts/sync-mogrts.mjs!
 */
(function () {
  var COMP_NAME = 'White Pill';
  var COMP_W = 1080;
  var COMP_H = 1920;
  var COMP_FPS = 30;
  var COMP_DUR = 6.0;
  var POS_Y_RATIO = 0.74;
  var FONT_SIZE = 64;
  var PAD_X = 80;
  var PAD_Y = 44;
  var CORNER_RADIUS = 28;

  if (!app.project) app.newProject();
  app.beginUndoGroup('Build Bol Studio White Pill MOGRT');

  var comp = app.project.items.addComp(COMP_NAME, COMP_W, COMP_H, 1, COMP_DUR, COMP_FPS);
  comp.bgColor = [0, 0, 0];

  // 1. Create centered black text layer
  var textLayer = comp.layers.addText('aaj kamaal trick');
  textLayer.name = 'Caption Text';

  var textProp = textLayer.property('ADBE Text Properties').property('ADBE Text Document');
  var textDoc = textProp.value;
  textDoc.fontSize = FONT_SIZE;
  textDoc.fillColor = [0.043, 0.047, 0.055]; // #0B0C0E
  textDoc.applyFill = true;
  textDoc.applyStroke = false;
  textDoc.justification = ParagraphJustification.CENTER_JUSTIFY;

  // Try preferred OFL / system bold sans fonts in order
  var fontChoices = ['Poppins-Bold', 'Montserrat-Bold', 'DMSans-Bold', 'HelveticaNeue-Bold', 'Arial-BoldMT'];
  for (var i = 0; i < fontChoices.length; i++) {
    try {
      textDoc.font = fontChoices[i];
      textProp.setValue(textDoc);
      break;
    } catch (e) {}
  }
  textProp.setValue(textDoc);

  // Dead-center anchor point regardless of text length or font
  textLayer.property('ADBE Transform Group').property('ADBE Anchor Point').expression =
    'var r = sourceRectAtTime(time, false);\n' +
    '[r.left + r.width / 2, r.top + r.height / 2];';

  textLayer.property('ADBE Transform Group').property('ADBE Position').setValue([COMP_W / 2, COMP_H * POS_Y_RATIO]);

  // Smooth master fade in (0.18s) and fade out (0.14s)
  var fadeExpr =
    'var tIn = easeOut(time - inPoint, 0, 0.18, 0, 100);\n' +
    'var tOut = easeIn(outPoint - time, 0, 0.14, 0, 100);\n' +
    'Math.min(tIn, tOut);';
  textLayer.property('ADBE Transform Group').property('ADBE Opacity').expression = fadeExpr;

  // Word-by-word slow reveal Text Animator (Opacity + subtle upward drift)
  var animators = textLayer.property('ADBE Text Properties').property('ADBE Text Animators');
  var animator = animators.addProperty('ADBE Text Animator');
  animator.name = 'Word By Word Reveal';

  var animProps = animator.property('ADBE Text Animator Properties');
  var animOpacity = animProps.addProperty('ADBE Text Opacity');
  animOpacity.setValue(0);
  var animPos = animProps.addProperty('ADBE Text Position 3D');
  animPos.setValue([0, 16, 0]);

  var selectors = animator.property('ADBE Text Selectors');
  var selector = selectors.addProperty('ADBE Text Selector');
  var advanced = selector.property('ADBE Text Range Advanced');
  // 3 = Words (1=Chars, 2=Chars excl spaces, 3=Words, 4=Lines)
  try { advanced.property('ADBE Text Range Type2').setValue(3); } catch (e) {}
  try { advanced.property('ADBE Text Selector Smoothness').setValue(55); } catch (e) {}

  var startProp = selector.property('ADBE Text Percent Start');
  startProp.expression =
    'var dur = Math.max(0.6, outPoint - inPoint - 0.3);\n' +
    'var revealEnd = 0.12 + Math.min(2.4, dur * 0.65);\n' +
    'linear(time - inPoint, 0.12, revealEnd, 0, 100);';

  // 2. Create auto-sizing rounded white pill background shape behind text
  var bgLayer = comp.layers.addShape();
  bgLayer.name = 'White Pill BG';
  bgLayer.moveAfter(textLayer);

  var contents = bgLayer.property('ADBE Root Vectors Group');
  var group = contents.addProperty('ADBE Vector Group');
  group.name = 'Pill';

  var groupVectors = group.property('ADBE Vectors Group');
  var rect = groupVectors.addProperty('ADBE Vector Shape - Rect');
  rect.property('ADBE Vector Rect Size').expression =
    'var r = thisComp.layer("Caption Text").sourceRectAtTime(time, false);\n' +
    '[Math.max(40, r.width + ' + PAD_X + '), Math.max(40, r.height + ' + PAD_Y + ')];';
  rect.property('ADBE Vector Rect Roundness').expression =
    'var h = content("Pill").content("Rectangle Path 1").size[1];\n' +
    'Math.min(h / 2, ' + CORNER_RADIUS + ');';

  var fill = groupVectors.addProperty('ADBE Vector Graphic - Fill');
  fill.property('ADBE Vector Fill Color').setValue([1, 1, 1, 1]);

  bgLayer.property('ADBE Transform Group').property('ADBE Position').setValue([COMP_W / 2, COMP_H * POS_Y_RATIO]);
  bgLayer.property('ADBE Transform Group').property('ADBE Opacity').expression = fadeExpr;

  // 3. Populate Essential Graphics Panel (ONLY Caption Text exposed)
  comp.motionGraphicsTemplateName = COMP_NAME;
  try {
    textProp.addToMotionGraphicsTemplateAs(comp, 'Caption Text');
  } catch (e) {
    alert('Could not auto-add Caption Text to Essential Graphics. Drag "Caption Text -> Source Text" into Essential Graphics manually.');
  }

  try { comp.openInViewer(); } catch (e) {}
  try { comp.openInEssentialGraphics(); } catch (e) {}

  app.endUndoGroup();

  alert(
    'White Pill comp created!\n\n' +
    'Final 2 clicks to export:\n' +
    '1. In Essential Graphics, click "Edit Properties" next to "Caption Text" and check "Enable Custom Font Selection".\n' +
    '2. Click "Export Motion Graphics Template..." and save as "White Pill.mogrt".\n\n' +
    'All motion, rounded corners, padding, and colors stay locked automatically.'
  );
})();
