using DotnetBank.Features;
using MediatR;
using Microsoft.AspNetCore.SignalR;

namespace DotnetBank;

public class TransfersHub(ISender sender) : Hub
{
    public async Task<bool> Send(string from, string to, int amount) =>
        await sender.Send(new TransferMoney(from, to, amount));

    public override Task OnConnectedAsync() => base.OnConnectedAsync();
}
