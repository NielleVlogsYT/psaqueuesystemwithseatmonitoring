const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto('file:///' + process.cwd().replace(/\\/g, '/') + '/unslop/preview-selection.html');
  await page.waitForTimeout(800);
  await page.screenshot({ path: 'unslop/after-selection.png' });

  await page.evaluate(() => {
    document.getElementById('selectionOverlay').style.display = 'none';
    document.getElementById('resultContent').innerHTML = [
      "<div class='text-success mb-3'><i class='fas fa-check-circle fa-3x'></i></div>",
      "<h3 class='font-weight-bold'>Ticket Issued!</h3>",
      "<p class='text-muted mb-0'>National ID</p>",
      "<p class='badge badge-danger'>Priority Lane</p>",
      "<div class='ticket-receipt'>",
      "  <small class='text-muted d-block mb-1'>YOUR QUEUE NUMBER</small>",
      "  <span class='ticket-label-large'>NID-014</span>",
      "</div>",
      "<p class='small text-muted mt-3'>Please wait for this number to be called.<br>Resetting in 5 seconds...</p>",
      "<button class='btn btn-outline-primary mt-2'>Done</button>"
    ].join('\n');
    document.getElementById('resultOverlay').style.display = 'flex';
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'unslop/after-result.png' });

  // Home screen without any popup
  await page.evaluate(() => {
    document.getElementById('resultOverlay').style.display = 'none';
  });
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'unslop/after-home.png' });

  await browser.close();
  console.log('done');
})();
