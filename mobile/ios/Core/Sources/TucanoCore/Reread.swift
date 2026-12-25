/// When to read again something the server only says has changed: one read at a time, and however
/// much news comes while it is on its way, a single other one at the end.
public struct Reread: Sendable {
    private var going = false
    private var again = false
    private var older = false
    public init() {}

    /// News asks for a read. False: one is on its way, and another follows it.
    public mutating func ask() -> Bool {
        if going { again = true; return false }
        going = true
        return true
    }

    /// The thing itself came another way: the read on its way may be from before it, or from after.
    public mutating func told() {
        if going { again = true; older = true }
    }

    /// The read ended. `keep`: its answer may replace what's here. `again`: ask for another now.
    public mutating func ended() -> (keep: Bool, again: Bool) {
        let end = (keep: !older, again: again)
        self = Reread()
        return end
    }
}
