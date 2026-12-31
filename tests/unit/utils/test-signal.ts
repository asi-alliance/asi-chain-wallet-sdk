interface ITestSignal {
    promise: Promise<void>;
    resolve: () => void;
}

export const createTestSignal = (): ITestSignal => {
    let resolve!: () => void;

    const promise: Promise<void> = new Promise<void>((complete) => {
        resolve = complete;
    });

    return { promise, resolve };
};
