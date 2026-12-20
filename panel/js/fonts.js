/**
 * Font selector options mapped to exact PostScript names expected by
 * Premiere Pro's MOGRT JSON `fontEditValue` array.
 *
 * Only free SIL/OFL fonts should be bundled in public installers; proprietary
 * fonts listed as MOGRT defaults (AppleGaramond, Coolvetica, etc.) work only
 * when the user already has them installed locally.
 */
window.BOL_FONTS = [
  { label: 'Keep MOGRT default font', postscript: '', group: 'Default' },
  { label: 'Poppins Bold', postscript: 'Poppins-Bold', group: 'OFL (Safe to bundle)' },
  { label: 'Poppins ExtraBold', postscript: 'Poppins-ExtraBold', group: 'OFL (Safe to bundle)' },
  { label: 'Montserrat Black', postscript: 'Montserrat-Black', group: 'OFL (Safe to bundle)' },
  { label: 'Montserrat ExtraBold', postscript: 'Montserrat-ExtraBold', group: 'OFL (Safe to bundle)' },
  { label: 'Montserrat Bold Italic', postscript: 'Montserrat-BoldItalic', group: 'OFL (Safe to bundle)' },
  { label: 'Roboto Bold', postscript: 'Roboto-Bold', group: 'OFL (Safe to bundle)' },
  { label: 'DM Sans Bold', postscript: 'DMSans-Bold', group: 'OFL (Safe to bundle)' },
  { label: 'Space Grotesk Bold', postscript: 'SpaceGrotesk-Bold', group: 'OFL (Safe to bundle)' },
  { label: 'Oswald Bold', postscript: 'Oswald-Bold', group: 'OFL (Safe to bundle)' },
  { label: 'Anton Regular', postscript: 'Anton-Regular', group: 'OFL (Safe to bundle)' },
  { label: 'Bebas Neue Regular', postscript: 'BebasNeue-Regular', group: 'OFL (Safe to bundle)' },
  { label: 'Playfair Display Bold', postscript: 'PlayfairDisplay-Bold', group: 'OFL (Safe to bundle)' },
  { label: 'Lora Bold Italic', postscript: 'Lora-BoldItalic', group: 'OFL (Safe to bundle)' },
  { label: 'STIX Two Text SemiBold', postscript: 'STIXTwoText-SemiBold', group: 'OFL (Safe to bundle)' },
  { label: 'Mukta Bold', postscript: 'Mukta-Bold', group: 'OFL Devanagari' },
  { label: 'Noto Sans Devanagari Bold', postscript: 'NotoSansDevanagari-Bold', group: 'OFL Devanagari' }
];
