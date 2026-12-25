# Lecture

Lecture records your class and writes out everything your professor says, so you can go back to the part you missed as many times as you need to. All of it happens on your Mac.

![Lecture with a class open, the transcript on the left and notes on the right](docs/lecture.webp)

*The class in the picture is just an example. Notes, flashcards, practice tests and focus topics are part of Pro, the rest is free.*

## Why I made it

When I took Calculus 2 I went to office hours a lot, and I kept asking about the same things because they just wouldn't click. My professor never made it a problem, but I felt like I was taking up his time. With this I can go back and hear it again on my own, and when I do have a question it's a better one.

## What it does

- Records class, or takes a recording you already have
- Works on the transcript while class is going, so it's ready seconds after you stop
- Plays the recording from any line you click
- Lets you mark a moment from any app, for when your professor says something and you know you'll want it later
- Puts everything that was said about the exam in one place
- Searches all of your classes at once
- Keeps your professor's slides next to the transcript

It works for any class where somebody is talking. Sit closer to the front if you can, because the better it hears your professor, the better the transcript comes out.

## Your recordings stay with you

Your recordings and transcripts are regular files in a Lecture folder in your Documents, and nothing gets uploaded. Lecture goes online to download the speech model, and later on to look for updates. You can turn the wifi off after that and it still works.

Ask your professor before you record, and check your school's rules, because they're different everywhere.

## Getting it

It isn't out yet. I'm aiming for early 2027, and you'll be able to download it from [emberlinesoftworks.com](https://emberlinesoftworks.com/lecture/). It needs a Mac with an M1 or newer.

If you don't want to wait, you can build it yourself.

## Building it

You'll need:

- Xcode's command line tools, `xcode-select --install`
- [Rust](https://rustup.rs)
- [Node](https://nodejs.org)
- CMake, `brew install cmake`

Then:

```
git clone https://github.com/emberlinesoftworks/lecture.git
cd lecture
npm install
npm run tauri dev
```

The first time takes a few minutes because it has to build the speech part too, and after that it's quick. When it opens it'll ask to download the speech model, which is about 500 MB.

To get an app you can keep in your Applications folder, run `npm run tauri build -- --bundles app` and look in `src-tauri/target/release/bundle/macos`.

## Free and Pro

Everything in this repo is free, and recording and transcripts always will be. Pro is what makes notes, flashcards and practice tests out of your classes, and that's how I pay for making more of these. Pro isn't open, so you'll see some of its buttons and screens in this code, but the part that does the work isn't here. The [website](https://emberlinesoftworks.com/lecture/) goes over what's in each one.

## Found a bug?

[Open an issue](https://github.com/emberlinesoftworks/lecture/issues) and tell me what you were doing, what happened, and what you thought would happen. A screenshot helps, but please don't post recordings of your class. If you'd rather email me, it's on the [help page](https://emberlinesoftworks.com/help/).

It's just me working on this, so I'm not taking pull requests right now. Ideas are welcome though, and I want to know what you get stuck on.

## What it's built with

[Tauri](https://tauri.app), [whisper.cpp](https://github.com/ggml-org/whisper.cpp) running OpenAI's Whisper, [MathLive](https://github.com/arnog/mathlive), [Temml](https://temml.org) and [PDF.js](https://github.com/mozilla/pdf.js). Lecture wouldn't exist without the people who made those.

## License

[GPLv3](LICENSE). You can use it, read it and change it, and if you share your version, it has to stay open too.
