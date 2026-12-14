using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;
using OmpDesktop;

internal static class ImageWriter
{
    static void Collect(string root, string path, List<string> files, List<SafeFileHandle> pins)
    {
        foreach (var item in Directory.EnumerateFileSystemEntries(path))
        {
            string name = item.Substring(root.Length + 1).Replace('\\', '/');
            Image.CheckName(name);
            var attrs = File.GetAttributes(item);
            Image.Check((attrs & FileAttributes.ReparsePoint) == 0);
            if ((attrs & FileAttributes.Directory) != 0)
            {
                pins.Add(Image.OpenExisting(item, true, false));
                Collect(root, item, files, pins);
            }
            else
            {
                Image.Check(files.Count < Image.MaxCount);
                files.Add(name);
            }
        }
    }

    static void Write(string[] args, List<SafeFileHandle> pins)
    {
        string root = args[0], output = args[1];
        var files = new List<string>();
        Image.PinAncestors(root, pins);
        Image.PinAncestors(output, pins);
        Collect(root, root, files, pins);
        files.Sort(StringComparer.Ordinal);
        Image.CheckNames(files);
        long total = 0;
        var rows = new StringBuilder();
        var buffer = new byte[131072];
        using (var file = new FileStream(Path.Combine(output, "image.zip"), FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            using (var archive = new ZipArchive(file, ZipArchiveMode.Create, true, Encoding.UTF8))
            foreach (var name in files)
            using (var handle = Image.OpenExisting(Path.Combine(root, name.Replace('/', '\\')), false, false))
            using (var input = new FileStream(handle, FileAccess.Read))
            using (var sha = SHA256.Create())
            {
                long size = input.Length;
                Image.Check(size <= Image.MaxTotal - total);
                total += size;
                var entry = archive.CreateEntry(name, CompressionLevel.Fastest);
                entry.LastWriteTime = new DateTimeOffset(1980, 1, 1, 0, 0, 0, TimeSpan.Zero);
                using (var stream = entry.Open())
                {
                    int n;
                    while ((n = input.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        sha.TransformBlock(buffer, 0, n, null, 0);
                        stream.Write(buffer, 0, n);
                    }
                    sha.TransformFinalBlock(buffer, 0, 0);
                }
                rows.Append(Image.Hex(sha.Hash)).Append(' ').Append(size).Append(' ')
                    .Append(Convert.ToBase64String(Image.Utf8.GetBytes(name))).Append('\n');
                Image.Check(rows.Length <= Image.MaxList);
            }
            file.Flush(true);
        }
        string header = Image.Header(args[2], args[3], args[4], args[5], files.Count, total);
        Image.Check(rows.Length + header.Length <= Image.MaxList);
        byte[] bytes = Encoding.ASCII.GetBytes(header + rows);
        using (var file = new FileStream(Path.Combine(output, "image.list"), FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            file.Write(bytes, 0, bytes.Length);
            file.Flush(true);
        }
    }

    static int Main(string[] args)
    {
        System.Threading.Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
        var pins = new List<SafeFileHandle>();
        try { Write(args, pins); return 0; }
        catch { return 1; }
        finally { foreach (var pin in pins) pin.Dispose(); }
    }
}
