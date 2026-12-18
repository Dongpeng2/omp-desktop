using System;
using System.IO;

static class IndexShareReader
{
    static int Main()
    {
        try
        {
            using (var file = File.Open(Environment.GetEnvironmentVariable("INDEX_FILE"),
                FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                Console.WriteLine(file.Length);
                Console.ReadLine();
            }
            return 0;
        }
        catch (Exception) { return 1; }
    }
}
