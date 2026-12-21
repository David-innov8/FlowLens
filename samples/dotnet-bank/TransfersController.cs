using DotnetBank.Features;
using MediatR;
using Microsoft.AspNetCore.Mvc;

namespace DotnetBank;

public record TransferRequest(string From, string To, int Amount);

[ApiController]
[Route("api/[controller]")]
public class TransfersController(ISender sender, IAccountRepo repo) : ControllerBase
{
    [HttpPost]
    public async Task<IActionResult> Create(TransferRequest req) =>
        await sender.Send(new TransferMoney(req.From, req.To, req.Amount)) ? Ok() : BadRequest();

    [HttpGet("{id}")]
    public IActionResult Balance(string id) => Ok(repo.Balance(id));
}

public static class TransferEndpoints
{
    public static async Task<IResult> Quick(TransferRequest req, ISender sender)
    {
        var command = new TransferMoney(req.From, req.To, req.Amount);
        return await sender.Send(command) ? Results.Ok() : Results.BadRequest();
    }
}
