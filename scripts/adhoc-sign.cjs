// electron-builder afterPack: without a Developer ID certificate the macOS app is signed
// ad hoc ("-"), so macOS says it cannot verify the developer (Open Anyway in Privacy &
// Security) instead of calling the app damaged. With a certificate (CSC_LINK) electron-builder
// signs it properly right after this, over this signature.
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin' || process.env.CSC_LINK) return;
  const app = path.join(context.appOutDir, context.packager.appInfo.productFilename + '.app');
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  console.log('  • signed ad hoc (no Developer ID certificate)  app=' + app);
};
