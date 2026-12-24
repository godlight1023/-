using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;

internal static class QuickSnipTests
{
    private static int failures;
    private static void Assert(bool condition, string message) { if (!condition) { failures++; Console.Error.WriteLine("FAIL: " + message); } }
    public static int Main()
    {
        Rectangle first = new Rectangle(20, 40, 120, 80);
        Rectangle second = new Rectangle(80, 70, 100, 100);
        Assert(Rectangle.Union(first, second) == new Rectangle(20, 40, 160, 130), "desktop bounds union should cover both monitors");
        using (Bitmap bitmap = new Bitmap(64, 48, PixelFormat.Format32bppArgb))
        {
            using (Graphics graphics = Graphics.FromImage(bitmap)) graphics.Clear(Color.ForestGreen);
            string temp = Path.Combine(Path.GetTempPath(), "quick-snip-test.png");
            bitmap.Save(temp, ImageFormat.Png);
            Assert(File.Exists(temp), "PNG save should create a file");
            using (Image loaded = Image.FromFile(temp)) Assert(loaded.Width == 64 && loaded.Height == 48, "saved image should preserve dimensions");
            File.Delete(temp);
            Assert(!File.Exists(temp), "test file should be cleaned up");
        }
        Console.WriteLine(failures == 0 ? "All QuickSnip tests passed." : failures + " test(s) failed.");
        return failures == 0 ? 0 : 1;
    }
}
