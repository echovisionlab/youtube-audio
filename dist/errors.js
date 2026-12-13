export class YoutubeAudioError extends Error {
    code;
    constructor(code, message, options) {
        super(message, options);
        this.name = 'YoutubeAudioError';
        this.code = code;
    }
}
//# sourceMappingURL=errors.js.map